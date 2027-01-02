import { spawn } from 'node:child_process';
import path from 'node:path';
import { rawFs as fs } from '../updater/rawFs';

export interface DetachedPsCommand {
  command: string;
  args: string[];
}

/**
 * Windows PowerShell 5.1 词法分析器将 ASCII 单引号与 4 个 Unicode 弯引号（U+2018–U+201B）
 * 均视为单引号定界符；遗漏其中任一字符都会导致单引号字符串提前闭合与命令注入。
 */
const PS_SINGLE_QUOTE_LIKE_RE = /['\u2018\u2019\u201A\u201B]/g;
const PS_UNSAFE_SINGLE_LITERAL_RE = /[\u2018\u2019\u201A\u201B\r\n\0]/;

/** 优先定位绝对路径的 Windows PowerShell，避免受异常 PATH 或当前目录劫持影响 */
export function resolveWindowsPowerShellExe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  if (platform === 'win32') {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // 回退到 PATH 查找
    }
  }
  return 'powershell.exe';
}

/** 转义 PowerShell 5.1 全部单引号同义字符（ASCII ' 及 Unicode U+2018–U+201B） */
export function escapePsSingleQuote(raw: string): string {
  return raw.replace(PS_SINGLE_QUOTE_LIKE_RE, '$&$&');
}

/** 将任意 UTF-8 字符串编码为 PowerShell 运行时解码表达式，彻底免疫引号/换行/弯引号注入 */
export function psUtf8Base64Expr(raw: string): string {
  const b64 = Buffer.from(raw, 'utf8').toString('base64');
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
}

/**
 * 返回可直接赋给 PowerShell 变量的表达式：
 * - 普通路径/文本保持可读单引号字面量（转义 ASCII 单引号）
 * - 含 Unicode 弯引号（U+2018–U+201B）或控制符时自动切换为 UTF-8 Base64 解码表达式
 */
export function psSafeStringExpr(raw: string): string {
  if (PS_UNSAFE_SINGLE_LITERAL_RE.test(raw)) {
    return psUtf8Base64Expr(raw);
  }
  return `'${raw.replace(/'/g, "''")}'`;
}

export function encodePowerShellUtf16Base64(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * 将完整 Windows PowerShell 脚本以 UTF-8 BOM 写入独立 `.ps1` 文件（执行结束自动自清理），
 * 并返回一个极短的 `Start-Process -WindowStyle Hidden` 启动器命令：
 * - 避免打包态 GUI 进程 `spawn(..., { detached: true })` 附带 `DETACHED_PROCESS` 导致
 *   Windows PowerShell 5.1 ConsoleHost 在无控制台宿主下静默以退出码 0 夭折；
 * - 彻底消除长脚本 `-EncodedCommand` 撞击 Windows `CreateProcess` 32,767 字符上限的风险；
 * - 使用 UTF-8 Base64 传参免疫路径中的空格、中文、单引号与 Unicode 弯引号。
 */
export function writeAndBuildWindowsDetachedPsLauncherCommand(
  scriptBody: string,
  scriptPath: string
): DetachedPsCommand {
  const diskScriptPath = path.resolve(scriptPath);
  const psScriptArgPath =
    process.platform === 'win32' ? path.win32.resolve(scriptPath) : diskScriptPath;
  if (/["\0\r\n]/.test(psScriptArgPath)) {
    throw new Error(`非法 PowerShell 脚本路径：${psScriptArgPath}`);
  }

  fs.mkdirSync(path.dirname(diskScriptPath), { recursive: true });
  const selfCleaningScript = [
    '$__volpulseSelfScriptPath = $PSCommandPath',
    'try {',
    scriptBody,
    '} finally {',
    '  if ($__volpulseSelfScriptPath) {',
    '    Remove-Item -LiteralPath $__volpulseSelfScriptPath -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
  ].join('\r\n');
  // 必须带 UTF-8 BOM，确保 Windows PowerShell 5.1 按 UTF-8 解析中文路径与日志文案
  fs.writeFileSync(diskScriptPath, `\uFEFF${selfCleaningScript}`, 'utf8');

  const psExe = resolveWindowsPowerShellExe();
  const launcherScript = [
    "$ErrorActionPreference = 'Stop'",
    `$psExe = ${psSafeStringExpr(psExe)}`,
    `$scriptPath = ${psSafeStringExpr(psScriptArgPath)}`,
    '$argStr = \'-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\' + $scriptPath + \'"\'',
    'Start-Process -FilePath $psExe -ArgumentList $argStr -WindowStyle Hidden',
  ].join('\n');
  const encoded = encodePowerShellUtf16Base64(launcherScript);

  return {
    command: psExe,
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ],
  };
}

/**
 * 以 `detached: false` 执行短生命周期 Start-Process 启动器，等待外层启动器返回退出码 0，
 * 并在启动失败或超时时显式抛出可读错误，彻底替代静默失效的裸 detached spawn。
 */
export function runWindowsDetachedLauncher(
  cmd: DetachedPsCommand,
  timeoutMs = 15_000,
  actionLabel = '脚本'
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd.command, cmd.args, {
      detached: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 2000) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const timeoutTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 忽略超时终止异常
      }
      finish(new Error(`启动${actionLabel}进程超时（> ${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.once('error', (err) => finish(err));
    child.once('exit', (code) => {
      if (code === 0) {
        finish();
      } else {
        const detail = stderr.trim().slice(0, 300);
        finish(
          new Error(`启动${actionLabel}失败（退出码 ${String(code)}${detail ? `：${detail}` : ''}）`)
        );
      }
    });
  });
}
