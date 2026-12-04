$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$readVolume = $false
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace Electremote {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    public class MMDeviceEnumerator {}

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator {
        void EnumAudioEndpoints(int dataFlow, uint stateMask, out IntPtr devices);
        void GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice {
        void Activate(ref Guid iid, uint context, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioEndpointVolume {
        void RegisterControlChangeNotify(IntPtr notify);
        void UnregisterControlChangeNotify(IntPtr notify);
        void GetChannelCount(out uint channels);
        void SetMasterVolumeLevel(float level, ref Guid context);
        void SetMasterVolumeLevelScalar(float level, ref Guid context);
        void GetMasterVolumeLevel(out float level);
        void GetMasterVolumeLevelScalar(out float level);
        void SetChannelVolumeLevel(uint channel, float level, ref Guid context);
        void SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
        void GetChannelVolumeLevel(uint channel, out float level);
        void GetChannelVolumeLevelScalar(uint channel, out float level);
        void SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
        void GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    public static class OutputVolume {
        static readonly IMMDeviceEnumerator Enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();

        public static object Read() {
            IMMDevice device = null;
            object endpoint = null;
            try {
                Enumerator.GetDefaultAudioEndpoint(0, 1, out device);
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                device.Activate(ref iid, 23, IntPtr.Zero, out endpoint);
                var output = (IAudioEndpointVolume)endpoint;
                float level;
                bool muted;
                output.GetMasterVolumeLevelScalar(out level);
                output.GetMute(out muted);
                return new { level = (int)Math.Round(level * 100), muted = muted };
            } finally {
                if (endpoint != null) Marshal.ReleaseComObject(endpoint);
                if (device != null) Marshal.ReleaseComObject(device);
            }
        }
    }
}
'@
  $readVolume = $true
} catch {
  # Windows can restrict dynamically compiled interop code.
}

$sessions = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $manager = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
    $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  $pending = $asTask.MakeGenericMethod($manager).Invoke($null, @($manager::RequestAsync()))
  if ($pending.Wait(3000)) {
    $sessions = $pending.GetAwaiter().GetResult()
  }
} catch {
  # The current Windows session may not provide system media controls.
}

# The pipe closes when the desktop app stops observing or exits.
$inputPipe = [Console]::OpenStandardInput()
$buffer = New-Object byte[] 1
$closed = $inputPipe.ReadAsync($buffer, 0, 1)
$previous = ''
while (!$closed.IsCompleted) {
  $volume = $null
  if ($readVolume) {
    try { $volume = [Electremote.OutputVolume]::Read() } catch {}
  }

  $playback = $null
  if ($null -ne $sessions) {
    try {
      $session = $sessions.GetCurrentSession()
      if ($null -ne $session) {
        $state = $session.GetPlaybackInfo().PlaybackStatus.ToString().ToLowerInvariant()
        if ($state -in @('playing', 'paused', 'stopped')) { $playback = $state }
      }
    } catch {}
  }

  $json = ConvertTo-Json -Compress -InputObject @{ volume = $volume; playback = $playback }
  if ($json -ne $previous) {
    [Console]::WriteLine($json)
    $previous = $json
  }
  [void]$closed.Wait(2000)
}
