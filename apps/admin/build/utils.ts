import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 当前执行 node 命令时所在的目录绝对路径（项目根目录） */
export const root = process.cwd();

/** 路径拼接 */
export function pathResolve(dir: string, base?: string): string {
  // Windows 上 fileURLToPath 返回反斜杠路径，不能用 / 正则剥离文件名
  const baseDir = base ? dirname(fileURLToPath(base)) : root;
  return resolve(baseDir, dir.replace(/^\.\//, ""));
}

/** 别名配置 */
export const alias: Record<string, string> = {
  "@": resolve(root, "src")
};

/** 环境变量类型包装 */
export function wrapperEnv(envConf: Record<string, string>): {
  VITE_CDN: string;
  VITE_PORT: number;
  VITE_COMPRESSION: string;
  VITE_PUBLIC_PATH: string;
} {
  const ret: Record<string, any> = {};
  for (const [key, value] of Object.entries(envConf)) {
    if (value === "true" || value === "false") {
      ret[key] = value === "true";
    } else if (/^\d+$/.test(value)) {
      ret[key] = Number(value);
    } else {
      ret[key] = value;
    }
  }
  return ret as unknown as {
    VITE_CDN: string;
    VITE_PORT: number;
    VITE_COMPRESSION: string;
    VITE_PUBLIC_PATH: string;
  };
}

/** 应用信息（用于构建时注入） */
export const __APP_INFO__ = {
  pkg: {
    name: "@mb-browser/admin",
    version: "6.2.0"
  },
  lastBuildTime: new Date().toISOString()
};
