import path from "node:path";

export function getRendererIndexPath(compiledMainDir: string): string {
  return path.resolve(compiledMainDir, "../../dist/index.html");
}

export function getPreloadPath(compiledMainDir: string): string {
  return path.resolve(compiledMainDir, "preload.js");
}

export function getEncryptionEncoderPath(
  compiledMainDir: string,
  isPackaged: boolean,
  resourcesPath: string,
  platform = process.platform,
  arch = process.arch,
): string {
  const resourceRoot = isPackaged ? resourcesPath : path.resolve(compiledMainDir, "../../resources");
  if (platform === "darwin" && (arch === "x64" || arch === "arm64")) {
    // Apple Silicon uses the bundled Intel encoder through Rosetta 2.
    return path.join(resourceRoot, "protocol", "encode", "h5encode-mac-amd64");
  }
  if (platform === "win32" && arch === "x64") return path.join(resourceRoot, "protocol", "encode", "h5encode-win-x86.exe");
  throw new Error(`Unsupported encryption encoder platform: ${platform}/${arch}`);
}

export function getEncryptionPreferencesPath(userDataPath: string): string {
  return path.join(userDataPath, "encryption-preferences.json");
}

/** 内置本地服务 INI 在开发环境位于 resources，打包后位于 app resources。 */
export function getLocalServiceConfigDirectory(
  compiledMainDir: string,
  isPackaged: boolean,
  resourcesPath: string,
): string {
  const resourceRoot = isPackaged ? resourcesPath : path.resolve(compiledMainDir, "../../resources");
  return path.join(resourceRoot, "local-service");
}

export function getDecryptionPreferencesPath(userDataPath: string): string {
  return path.join(userDataPath, "decryption-preferences.json");
}
