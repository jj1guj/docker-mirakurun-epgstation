// enc.mts と enc-software.mts が共有する、動画長の取得と、FFmpeg の進捗の書き出し。
import { execFile, spawn, type ChildProcess } from 'node:child_process';

/** 動画長（秒）を ffprobe で取得する。 */
export const getDuration = (ffprobe: string, filePath: string): Promise<number> => {
    return new Promise((resolve, reject) => {
        execFile(ffprobe, ['-v', '0', '-show_format', '-of', 'json', filePath], (err, stdout) => {
            if (err) {
                reject(err);

                return;
            }

            try {
                const result = JSON.parse(stdout) as { format: { duration: string } };
                resolve(parseFloat(result.format.duration));
            } catch (err) {
                reject(err);
            }
        });
    });
};

// 想定する log
// frame= 5159 fps= 11 q=29.0 size=  122624kB time=00:02:51.84 bitrate=5845.8kbits/s dup=19 drop=0 speed=0.372x
// 字幕を出力に含むと、time・bitrate・speed は最後まで N/A になる。
// frame=  906 fps=412 q=-1.0 size=   63151KiB time=N/A bitrate=N/A dup=14 drop=0 speed=N/A
const progressPattern =
    /frame=\s*(?<frame>\d+)\sfps=\s*(?<fps>\d+(?:\.\d+)?)\sq=\s*(?<q>[+-]?\d+(?:\.\d+)?)\sL?size=\s*(?<size>\d+(?:\.\d+)?)(?:kB|KiB)\stime=\s*(?:N\/A|(?<time>\d+[:\.\d+]*))\sbitrate=\s*(?:N\/A|(?<bitrate>\d+(?:\.\d+)?)kbits\/s)(?:\sdup=\s*(?<dup>\d+))?(?:\sdrop=\s*(?<drop>\d+))?\sspeed=\s*(?:N\/A|(?<speed>\d+(?:\.\d+)?)x)/;

/** ffmpeg が最初に書く出力の説明から、出力の映像のコマの速さ（fps）を読む。まだ書かれていなければ null。 */
export const readOutputFps = (text: string): number | null => {
    const output = text.indexOf('Output #0');
    if (output === -1) return null;
    const fps = /Stream #0:\d+.*: Video: .*?(\d+(?:\.\d+)?) fps/.exec(text.slice(output))?.[1];

    return fps === undefined ? null : parseFloat(fps);
};

/** `HH:MM:SS.ss` を秒にする。 */
const toSeconds = (time: string): number => {
    let current = 0;
    const times = time.split(':');
    for (let i = 0; i < times.length; i++) {
        const value = parseFloat(times[i] ?? '');
        if (i == 0) {
            current += value * 3600;
        } else if (i == 1) {
            current += value * 60;
        } else if (i == 2) {
            current += value;
        }
    }

    return current;
};

/** 秒を `HH:MM:SS.ss` にする。 */
const toTime = (seconds: number): string => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds - hours * 3600 - minutes * 60;

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${rest.toFixed(2).padStart(5, '0')}`;
};

/**
 * FFmpeg の 1 行の log を、EPGStation のエンコード進捗の JSON にする（対象外の行は null）。
 * {"type":"progress","percent": 0.8, "log": "view log" }、percent は 1.0 で 100%。
 * time が N/A のときは、コマの数を出力のコマの速さ（outputFps）で割って経過時間にし、bitrate と speed もそこから出す。
 */
export const formatProgress = (line: string, duration: number, outputFps: number | null = null): string | null => {
    if (!line.startsWith('frame')) return null;
    const groups = line.match(progressPattern)?.groups;
    if (groups === undefined) return null;

    const frame = parseInt(groups.frame ?? '');
    const fps = parseFloat(groups.fps ?? '');
    const size = parseInt(groups.size ?? '');
    const drop = groups.drop == null ? 0 : parseInt(groups.drop);

    let seconds: number;
    let time: string;
    let bitrate: string;
    let speed: string;
    if (groups.time !== undefined) {
        seconds = toSeconds(groups.time);
        time = groups.time;
        bitrate = groups.bitrate ?? (seconds > 0 ? ((size * 8) / seconds).toFixed(1) : '0');
        speed = groups.speed ?? (outputFps !== null && outputFps > 0 ? (fps / outputFps).toFixed(2) : '0');
    } else if (outputFps !== null && outputFps > 0) {
        seconds = frame / outputFps;
        time = toTime(seconds);
        bitrate = seconds > 0 ? ((size * 8) / seconds).toFixed(1) : '0';
        speed = (fps / outputFps).toFixed(2);
    } else {
        return null;
    }
    const percent = seconds / duration;
    const log = `frame= ${frame} fps=${fps} size=${size} time=${time} bitrate=${bitrate} drop=${drop} speed=${speed}`;

    return JSON.stringify({ type: 'progress', percent: percent, log: log });
};

/**
 * EPGStation は止めるとき、先に標準出力と標準エラー出力の管を閉じ、その後で SIGINT を送る。
 * 閉じた管へ書いた失敗（EPIPE）で落ちると SIGINT を受け取れず、FFmpeg が残る。そこで書く失敗は無視し、
 * SIGINT と SIGTERM は FFmpeg へ渡し、このスクリプトが何かの理由で終わるときも FFmpeg を止める。
 */
export const stopWithThisProcess = (getChild: () => ChildProcess | null): void => {
    process.stdout.on('error', () => undefined);
    process.stderr.on('error', () => undefined);
    const stop = (): void => {
        const child = getChild();
        if (child !== null && child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('exit', stop);
};

/** FFmpeg を動かし、stderr はそのまま流しつつ、進捗を標準出力に書き出す。終了コードを引き継ぐ。 */
export const runWithProgress = async (ffmpeg: string, ffprobe: string, input: string, args: string[]): Promise<void> => {
    // 進捗計算のために動画の長さを取得
    const duration = await getDuration(ffprobe, input);

    const child = spawn(ffmpeg, args);
    stopWithThisProcess(() => child);
    // 出力の説明を読み終えるまでの stderr（コマの速さを読むため）
    let header = '';
    let outputFps: number | null = null;

    child.stderr.on('data', (data: Buffer) => {
        process.stderr.write(data);

        if (outputFps === null && header.length < 65536) {
            header += String(data);
            outputFps = readOutputFps(header);
        }
        for (const line of String(data).split(/[\r\n]/)) {
            const progress = formatProgress(line, duration, outputFps);
            if (progress !== null) console.log(progress);
        }
    });

    child.on('error', err => {
        console.error(err);
        throw new Error(String(err));
    });

    child.on('close', code => {
        process.exitCode = code ?? undefined;
    });
};
