import { execFileSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDirectory = fileURLToPath(new URL('..', import.meta.url));
const nativeDirectory = path.join(desktopDirectory, 'native');
const destination = path.join(desktopDirectory, 'resources', 'media-status');

if (process.platform === 'darwin') {
  try {
    execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' });
    await mkdir(destination, { recursive: true });
    execFileSync(
      '/usr/bin/xcrun',
      [
        'clang',
        '-fblocks',
        '-O2',
        '-arch',
        process.arch === 'arm64' ? 'arm64' : 'x86_64',
        '-mmacosx-version-min=12.0',
        path.join(nativeDirectory, 'macos-volume.c'),
        '-framework',
        'CoreAudio',
        '-o',
        path.join(destination, 'macos-volume'),
      ],
      { stdio: 'inherit' },
    );
  } catch (error) {
    if (!process.argv.includes('--optional')) {
      throw error;
    }
    console.warn('Unable to build the optional macOS volume helper.', error.message);
  }
} else if (process.platform === 'win32') {
  await mkdir(destination, { recursive: true });
  await copyFile(
    path.join(nativeDirectory, 'windows-media.ps1'),
    path.join(destination, 'windows-media.ps1'),
  );
}
