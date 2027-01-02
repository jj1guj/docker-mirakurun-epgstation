// CPU（libx264）で H.264 にエンコードする。GPU を使えないときのためのもの。
import { runWithProgress } from './enc-progress.mts';

const ffmpeg = process.env.FFMPEG ?? '';
const ffprobe = process.env.FFPROBE ?? '';

const input = process.env.INPUT ?? '';
const output = process.env.OUTPUT ?? '';
const isDualMono = parseInt(process.env.AUDIOCOMPONENTTYPE ?? '', 10) == 2;
const args = ['-y'];

// 字幕用
args.push('-fix_sub_duration');
// input 設定
args.push('-i', input);
// ビデオストリーム設定
args.push('-map', '0:v', '-c:v', 'libx264');
// インターレス解除
args.push('-vf', 'yadif');
// オーディオストリーム設定
if (isDualMono) {
    args.push(
        '-filter_complex',
        'channelsplit[FL][FR]',
        '-map', '[FL]',
        '-map', '[FR]',
        '-metadata:s:a:0', 'language=jpn',
        '-metadata:s:a:1', 'language=eng',
        '-ac', '1',
    );
} else {
    args.push('-map', '0:a:0');
}
args.push('-c:a', 'aac');
// 字幕ストリーム設定
// 終わりの無い字幕は mp4 に書けない長さになり、エンコードが失敗するので、1 つの表示を 15 秒までにする。
args.push('-map', '0:s?', '-c:s', 'mov_text', '-bsf:s', 'setts=duration=min(DURATION\\,15/TB)');
// 品質設定
args.push('-preset', 'veryfast', '-crf', '26');
// 出力ファイル
args.push(output);

void runWithProgress(ffmpeg, ffprobe, input, args);
