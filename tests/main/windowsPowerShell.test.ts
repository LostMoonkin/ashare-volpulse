import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  encodePowerShellUtf16Base64,
  escapePsSingleQuote,
  psSafeStringExpr,
  psUtf8Base64Expr,
  resolveWindowsPowerShellExe,
  runWindowsDetachedLauncher,
  writeAndBuildWindowsDetachedPsLauncherCommand,
} from '../../src/main/utils/windowsPowerShell';

const execFileAsync = promisify(execFile);

describe('windowsPowerShell shared security and detached launcher utilities', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-win-ps-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('escapes ASCII single quotes and all Unicode smart quotes (U+2018-U+201B)', () => {
    const raw = "a'b\u2018c\u2019d\u201Ae\u201Bf";
    expect(escapePsSingleQuote(raw)).toBe("a''b\u2018\u2018c\u2019\u2019d\u201A\u201Ae\u201B\u201Bf");
    expect(psSafeStringExpr("D:\\O'Brien\\App")).toBe("'D:\\O''Brien\\App'");
    expect(psSafeStringExpr('D:\\O\u2019Brien\\App')).toContain('FromBase64String(');
    expect(psSafeStringExpr('line1\nline2')).toContain('FromBase64String(');
    expect(psUtf8Base64Expr('测试')).toContain('FromBase64String(');
  });

  it('resolves absolute Windows PowerShell path on win32 and falls back on non-win32', () => {
    expect(resolveWindowsPowerShellExe({}, 'darwin')).toBe('powershell.exe');
    expect(resolveWindowsPowerShellExe({}, 'linux')).toBe('powershell.exe');
    if (process.platform === 'win32') {
      const exe = resolveWindowsPowerShellExe(process.env, 'win32');
      expect(exe.toLowerCase()).toContain('\\system32\\windowspowershell\\v1.0\\powershell.exe');
    }
  });

  it('neutralizes Unicode smart-quote injection and executes detached launcher cleanly on Windows', async () => {
    if (process.platform !== 'win32') return;

    const payload = 'O\u2019Brien; Write-Output INJECTED_PAYLOAD; #';
    const expr = psSafeStringExpr(payload);
    const checkScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$val = ${expr}`,
      'Write-Output $val',
    ].join('\n');
    const { stdout } = await execFileAsync(
      resolveWindowsPowerShellExe(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        encodePowerShellUtf16Base64(checkScript),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 }
    );
    expect(stdout.trim()).toBe(payload);

    // 真实运行含弯引号、单引号与中文的路径并验证自清理
    const dir = createTempDir();
    const weirdDir = path.join(dir, "O'Brien O\u2019Neil 中文 空格");
    const scriptPath = path.join(weirdDir, 'launcher-test.ps1');
    const markerPath = path.join(weirdDir, 'ok.txt');
    const body = `[System.IO.File]::WriteAllText(${psSafeStringExpr(markerPath)}, 'SMART_QUOTE_OK', [System.Text.UTF8Encoding]::new($false))`;
    const cmd = writeAndBuildWindowsDetachedPsLauncherCommand(body, scriptPath);
    await runWindowsDetachedLauncher(cmd, 15_000, '测试启动器');

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (!fs.existsSync(markerPath) || fs.existsSync(scriptPath))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.readFileSync(markerPath, 'utf8')).toBe('SMART_QUOTE_OK');
    expect(fs.existsSync(scriptPath)).toBe(false);

    // 失败启动器应显式 reject，而不是静默成功
    await expect(
      runWindowsDetachedLauncher(
        {
          command: resolveWindowsPowerShellExe(),
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-EncodedCommand',
            encodePowerShellUtf16Base64('Write-Error "boom"; exit 7'),
          ],
        },
        10_000,
        '失败启动器'
      )
    ).rejects.toThrow(/退出码 7/);
  }, 25_000);
});
