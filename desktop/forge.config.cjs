// @ts-check
const path = require('node:path');
const fs = require('node:fs/promises');
const { buildHelper } = require('./scripts/helper-build.ts');
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseVersion, FuseV1Options } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    asar: true,
    appBundleId: 'com.console.desktop',
    executableName: 'Console Desktop',
    ignore: [/^\/build(?:\/|$)/, /^\/helper(?:\/|$)/, /^\/src(?:\/|$)/, /^\/tsconfig.*\.json$/, /^\/test(?:\/|$)/, /^\/scripts(?:\/|$)/, /^\/config\./, /^\/README\.md$/, /^\/Makefile$/, /\.map$/],
    extendInfo: { NSMicrophoneUsageDescription: 'Console Voice uses your microphone for voice conversations.' },
    ...(process.env.CONSOLE_DESKTOP_SIGN_IDENTITY ? {
      osxSign: {
        identity: process.env.CONSOLE_DESKTOP_SIGN_IDENTITY,
        identityValidation: false,
        preAutoEntitlements: false,
        /** @param {string} filePath */
        optionsForFile: filePath => ({
          hardenedRuntime: true,
          entitlements: typeof filePath === 'string' && /(?:^|\/)Contents\/Helpers\/ptt-helper$/.test(filePath)
            ? [] : path.join(__dirname, 'entitlements.plist'),
          timestamp: 'none',
        }),
      },
    } : {}),
  },
  hooks: {
    /** @param {unknown} _config @param {string} platform @param {string} arch */
    generateAssets: async (_config, platform, arch) => {
      const { buildDesktop } = await import('./scripts/build.ts');
      await buildDesktop();
      return buildHelper(platform, arch);
    },
    /** @param {unknown} _config @param {string} buildPath */
    packageAfterCopy: async (_config, buildPath) => {
      const target = path.resolve(buildPath, '..', '..', 'Helpers', 'ptt-helper');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(__dirname, 'build', 'ptt-helper'), target);
      await fs.chmod(target, 0o755);
    },
  },
  makers: [{ name: '@electron-forge/maker-zip', platforms: ['darwin'] }],
  plugins: [new FusesPlugin({
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  })],
};
