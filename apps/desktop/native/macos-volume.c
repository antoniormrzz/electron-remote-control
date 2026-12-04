#include <AudioToolbox/AudioHardwareService.h>
#include <CoreAudio/CoreAudio.h>
#include <math.h>
#include <stdio.h>
#include <unistd.h>

static const AudioObjectPropertyAddress defaultOutput = {
    kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal,
    kAudioObjectPropertyElementMain,
};

static AudioObjectID device = kAudioObjectUnknown;
static UInt32 channels[2] = {1, 2};

static AudioObjectPropertyAddress output_property(AudioObjectPropertySelector selector,
                                                  UInt32 channel) {
    return (AudioObjectPropertyAddress){selector, kAudioDevicePropertyScopeOutput, channel};
}

static Boolean read_property(AudioObjectID object, AudioObjectPropertyAddress address,
                             UInt32 size, void *value) {
    return AudioObjectGetPropertyData(object, &address, 0, NULL, &size, value) == noErr;
}

static void send_volume(void) {
    if (device == kAudioObjectUnknown) {
        puts("null");
        fflush(stdout);
        return;
    }
    Float32 level = 0;
    Boolean hasVolume = read_property(device,
        output_property(kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                        kAudioObjectPropertyElementMain), sizeof(level), &level);
    if (!hasVolume) {
        hasVolume = read_property(device, output_property(kAudioDevicePropertyVolumeScalar,
                                  kAudioObjectPropertyElementMain), sizeof(level), &level);
    }
    if (!hasVolume) {
        for (size_t i = 0; i < 2; i++) {
            Float32 channelLevel;
            if (read_property(device, output_property(kAudioDevicePropertyVolumeScalar, channels[i]),
                              sizeof(channelLevel), &channelLevel)) {
                level = fmaxf(level, channelLevel);
                hasVolume = true;
            }
        }
    }

    if (!hasVolume || !isfinite(level)) {
        puts("null");
    } else {
        UInt32 muted = 0;
        if (!read_property(device, output_property(kAudioDevicePropertyMute,
                           kAudioObjectPropertyElementMain), sizeof(muted), &muted)) {
            UInt32 left = 0, right = 0;
            read_property(device, output_property(kAudioDevicePropertyMute, channels[0]),
                          sizeof(left), &left);
            read_property(device, output_property(kAudioDevicePropertyMute, channels[1]),
                          sizeof(right), &right);
            muted = left && right;
        }
        printf("{\"level\":%d,\"muted\":%s}\n", (int)lroundf(level * 100), muted ? "true" : "false");
    }
    fflush(stdout);
}

static AudioObjectPropertyListenerBlock deviceChanged = ^(UInt32 count,
                                                         const AudioObjectPropertyAddress *addresses) {
    send_volume();
};

static void watch_device(Boolean subscribe) {
    const UInt32 elements[] = {kAudioObjectPropertyElementMain, channels[0], channels[1]};
    const AudioObjectPropertySelector selectors[] = {kAudioDevicePropertyVolumeScalar,
                                                     kAudioDevicePropertyMute};
    for (size_t s = 0; s < 2; s++) {
        for (size_t i = 0; i < 3; i++) {
            AudioObjectPropertyAddress address = output_property(selectors[s], elements[i]);
            if (subscribe && AudioObjectHasProperty(device, &address)) {
                AudioObjectAddPropertyListenerBlock(device, &address, dispatch_get_main_queue(), deviceChanged);
            } else if (!subscribe) {
                AudioObjectRemovePropertyListenerBlock(device, &address, dispatch_get_main_queue(), deviceChanged);
            }
        }
    }
}

static void update_output_device(void) {
    if (device != kAudioObjectUnknown) {
        watch_device(false);
    }
    device = kAudioObjectUnknown;
    read_property(kAudioObjectSystemObject, defaultOutput, sizeof(device), &device);
    channels[0] = 1;
    channels[1] = 2;
    if (device != kAudioObjectUnknown) {
        read_property(device, output_property(kAudioDevicePropertyPreferredChannelsForStereo,
                      kAudioObjectPropertyElementMain), sizeof(channels), channels);
        watch_device(true);
    }
    send_volume();
}

int main(void) {
    if (AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &defaultOutput,
        dispatch_get_main_queue(), ^(UInt32 count, const AudioObjectPropertyAddress *addresses) {
            update_output_device();
        }) != noErr) {
        return 1;
    }

    dispatch_source_t parent = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0,
                                                      dispatch_get_main_queue());
    dispatch_source_set_event_handler(parent, ^{
        char byte;
        if (read(STDIN_FILENO, &byte, 1) <= 0) {
            _exit(0);
        }
    });
    dispatch_resume(parent);
    update_output_device();
    dispatch_main();
}
