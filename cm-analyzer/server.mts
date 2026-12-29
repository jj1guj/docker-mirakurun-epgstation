// CM の位置を JoinLogoScp で求める HTTP サーバー。enc-cm.mts が POST /analyze で呼ぶ。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = 3000;
const recordedRoot = '/app/recorded';
const workRoot = '/work';
const trialRoot = '/join_logo_scp_trial';
const chapterCommand = path.join(trialRoot, 'bin', 'chapter_exe');
const joinLogoScpCommand = path.join(trialRoot, 'bin', 'join_logo_scp');
const joinLogoScpScript = path.join(trialRoot, 'JL', 'JL_標準.txt');
const tsreadexCommand = path.join(trialRoot, 'bin', 'tsreadex');
const maxBodySize = 64 * 1024;
let busy = false;

/** 残す範囲（フレーム番号、両端を含む）。 */
interface Range {
    start: number;
    end: number;
}

/** 失敗した解析。ここまでのログの末尾を応答に含める。 */
interface AnalysisError extends Error {
    logTail?: string;
}

type Capture = (data: Buffer | string) => void;

const sendJson = (response: http.ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
};

const sanitizeName = (value: string): string => {
    return value.replace(/[^0-9A-Za-z_.\-\u3000-\u30ff\u3400-\u9fff]/g, '_').slice(0, 180);
};

const parseTrimFile = (filePath: string): Range[] => {
    const content = fs.readFileSync(filePath, 'utf8');
    const ranges: Range[] = [];
    const pattern = /Trim\(\s*(\d+)\s*,\s*(\d+)\s*\)/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(content)) !== null) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
            throw new Error('Invalid Trim range');
        }
        ranges.push({ start, end });
    }

    if (ranges.length === 0) {
        throw new Error('JoinLogoScp produced no Trim ranges');
    }

    return ranges;
};

const exitError = (command: string, code: number | null, signal: NodeJS.Signals | null): Error => {
    return new Error(`${path.basename(command)} exited with ${signal ? `signal ${signal}` : `code ${code}`}`);
};

const runCommand = (command: string, args: string[], capture: Capture): Promise<void> => {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: trialRoot,
            env: Object.assign({}, process.env, { HOME: '/root' }),
        });

        child.stdout.on('data', capture);
        child.stderr.on('data', capture);
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code === 0) {
                resolve();
            } else {
                reject(exitError(command, code, signal));
            }
        });
    });
};

// 標準出力をファイルへ書き出す（tsreadex の出力 TS 用）。標準エラーはログへ流す。
const runCommandToFile = (command: string, args: string[], outputFile: string, capture: Capture): Promise<void> => {
    return new Promise((resolve, reject) => {
        const output = fs.openSync(outputFile, 'w');
        const child = spawn(command, args, {
            cwd: trialRoot,
            stdio: ['ignore', output, 'pipe'],
        });

        // stdio で 'pipe' を指定しているので stderr はある。
        child.stderr!.on('data', capture);
        child.on('error', error => {
            fs.closeSync(output);
            reject(error);
        });
        child.on('close', (code, signal) => {
            fs.closeSync(output);
            if (code === 0) {
                resolve();
            } else {
                reject(exitError(command, code, signal));
            }
        });
    });
};

const writeInputAvs = (inputAvs: string, tsFile: string): void => {
    fs.writeFileSync(inputAvs, [
        `TSFilePath=${JSON.stringify(tsFile)}`,
        'LWLibavVideoSource(TSFilePath, repeat=true, dominance=1)',
        'AudioDub(last,LWLibavAudioSource(TSFilePath, stream_index=1, av_sync=true))',
        '',
    ].join('\n'));
};

const runChapterExe = (inputAvs: string, chapterFile: string, capture: Capture): Promise<void> => {
    return runCommand(chapterCommand, [
        '-v', inputAvs,
        '-s', '8',
        '-e', '4',
        '-o', chapterFile,
    ], capture);
};

const analyze = (body: { input?: unknown; jobName?: unknown }): Promise<{ ranges: Range[]; log: string }> => {
    return new Promise((resolve, reject) => {
        if (typeof body.input !== 'string' || typeof body.jobName !== 'string') {
            reject(new Error('input and jobName are required'));
            return;
        }

        const input = path.resolve(body.input);
        const rootPrefix = recordedRoot + path.sep;
        if (!input.startsWith(rootPrefix) || !fs.statSync(input).isFile()) {
            reject(new Error('input must be a file under /app/recorded'));
            return;
        }

        const safeName = sanitizeName(body.jobName);
        if (safeName.length === 0) {
            reject(new Error('jobName is invalid'));
            return;
        }

        const jobDirectory = path.join(workRoot, safeName);
        const linkedInput = path.join(jobDirectory, safeName + '.ts');
        const resultDirectory = path.join(trialRoot, 'result', safeName);
        const inputAvs = path.join(resultDirectory, 'in_org.avs');
        const chapterFile = path.join(resultDirectory, 'obs_chapterexe.txt');
        const trimFile = path.join(resultDirectory, 'obs_cut.avs');
        const analysisFile = path.join(resultDirectory, 'obs_jlscp.txt');

        fs.rmSync(jobDirectory, { recursive: true, force: true });
        fs.rmSync(resultDirectory, { recursive: true, force: true });
        fs.mkdirSync(jobDirectory, { recursive: true });
        fs.mkdirSync(resultDirectory, { recursive: true });
        fs.symlinkSync(input, linkedInput);
        writeInputAvs(inputAvs, linkedInput);

        let logTail = '';

        const capture: Capture = data => {
            const text = String(data);
            process.stdout.write(text);
            logTail = (logTail + text).slice(-65536);
        };

        (async () => {
            try {
                try {
                    await runChapterExe(inputAvs, chapterFile, capture);
                } catch (error) {
                    // データ放送や中身の無い副音声などを含む TS で、L-SMASH Works（liblsmashsource）が
                    // 索引作成中に落ちることがある。映像・主音声以外のパケットを取りのぞいた TS で 1 回だけやり直す。
                    // tsreadex はパケットを組み直さないので、映像のフレーム番号は元の TS と同じになる
                    // （ffmpeg -c copy で再多重化すると先頭の不完全なフレームが落ち、CM 境界がずれる）。
                    capture(`chapter_exe failed (${(error as Error).message}); retrying with tsreadex-filtered TS\n`);
                    const filteredInput = path.join(jobDirectory, safeName + '.filtered.ts');
                    await runCommandToFile(tsreadexCommand, [
                        '-x', '18/38/39',
                        '-n', '-1',
                        '-b', '2',
                        '-c', '2',
                        '-u', '2',
                        input,
                    ], filteredInput, capture);
                    writeInputAvs(inputAvs, filteredInput);
                    fs.rmSync(chapterFile, { force: true });
                    await runChapterExe(inputAvs, chapterFile, capture);
                }
                capture('join_logo_scp: analyzing without logo data\n');
                await runCommand(joinLogoScpCommand, [
                    '-inscp', chapterFile,
                    '-incmd', joinLogoScpScript,
                    '-o', trimFile,
                    '-oscp', analysisFile,
                ], capture);
                const ranges = parseTrimFile(trimFile);
                resolve({ ranges, log: logTail });
            } catch (error) {
                (error as AnalysisError).logTail = logTail;
                reject(error);
            } finally {
                fs.rmSync(jobDirectory, { recursive: true, force: true });
            }
        })();
    });
};

const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
        sendJson(response, 200, { status: 'ok', busy });
        return;
    }

    if (request.method !== 'POST' || request.url !== '/analyze') {
        sendJson(response, 404, { error: 'Not found' });
        return;
    }

    if (busy) {
        sendJson(response, 409, { error: 'Analyzer is busy' });
        return;
    }

    let rawBody = '';
    request.on('data', (chunk: Buffer) => {
        rawBody += chunk;
        if (Buffer.byteLength(rawBody) > maxBodySize) {
            request.destroy();
        }
    });
    request.on('end', async () => {
        busy = true;
        try {
            const result = await analyze(JSON.parse(rawBody) as { input?: unknown; jobName?: unknown });
            sendJson(response, 200, result);
        } catch (error) {
            sendJson(response, 500, {
                error: (error as AnalysisError).message,
                log: (error as AnalysisError).logTail || '',
            });
        } finally {
            busy = false;
        }
    });
});

server.listen(port, '0.0.0.0', () => {
    console.log(`CM analyzer listening on port ${port}`);
});
