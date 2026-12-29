// enc.mts と enc-software.mts が共有する、動画長の取得と、FFmpeg の進捗の書き出し。
import { execFile, spawn } from 'node:child_process';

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
const progressPattern =
    /frame=\s*(?<frame>\d+)\sfps=\s*(?<fps>\d+(?:\.\d+)?)\sq=\s*(?<q>[+-]?\d+(?:\.\d+)?)\sL?size=\s*(?<size>\d+(?:\.\d+)?)(?:kB|KiB)\stime=\s*(?<time>\d+[:\.\d+]*)\sbitrate=\s*(?<bitrate>\d+(?:\.\d+)?)kbits\/s(?:\sdup=\s*(?<dup>\d+))?(?:\sdrop=\s*(?<drop>\d+))?\sspeed=\s*(?<speed>\d+(?:\.\d+)?)x/;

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

/**
 * FFmpeg の 1 行の log を、EPGStation のエンコード進捗の JSON にする（対象外の行は null）。
 * {"type":"progress","percent": 0.8, "log": "view log" }、percent は 1.0 で 100%。
 */
export const formatProgress = (line: string, duration: number): string | null => {
    if (!line.startsWith('frame')) return null;
    const groups = line.match(progressPattern)?.groups;
    if (groups === undefined) return null;

    const frame = parseInt(groups.frame ?? '');
    const fps = parseFloat(groups.fps ?? '');
    const size = parseInt(groups.size ?? '');
    const time = groups.time ?? '';
    const bitrate = parseFloat(groups.bitrate ?? '');
    const drop = groups.drop == null ? 0 : parseInt(groups.drop);
    const speed = parseFloat(groups.speed ?? '');

    const percent = toSeconds(time) / duration;
    const log = `frame= ${frame} fps=${fps} size=${size} time=${time} bitrate=${bitrate} drop=${drop} speed=${speed}`;

    return JSON.stringify({ type: 'progress', percent: percent, log: log });
};

/** FFmpeg を動かし、stderr はそのまま流しつつ、進捗を標準出力に書き出す。終了コードを引き継ぐ。 */
export const runWithProgress = async (ffmpeg: string, ffprobe: string, input: string, args: string[]): Promise<void> => {
    // 進捗計算のために動画の長さを取得
    const duration = await getDuration(ffprobe, input);

    const child = spawn(ffmpeg, args);

    child.stderr.on('data', (data: Buffer) => {
        process.stderr.write(data);

        for (const line of String(data).split('\n')) {
            const progress = formatProgress(line, duration);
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

    process.on('SIGINT', () => {
        child.kill('SIGINT');
    });
};
