// QSV（Intel の GPU）で H.264 にエンコードする。EPGStation の encode の cmd から呼ばれる。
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
args.push(
    '-fflags', '+discardcorrupt',
    '-err_detect', 'ignore_err',
    '-init_hw_device', 'vaapi=va:/dev/dri/renderD128',
    '-init_hw_device', 'qsv=qs@va',
    '-filter_hw_device', 'qs',
    '-hwaccel', 'qsv',
    '-hwaccel_device', 'qs',
    '-hwaccel_output_format', 'qsv',
    '-c:v', 'mpeg2_qsv',
    '-i', input,
);
// ビデオストリーム設定
args.push('-map', '0:v:0', '-c:v', 'h264_qsv');
// インターレス解除
args.push('-vf', 'vpp_qsv=deinterlace=advanced:rate=frame:async_depth=1');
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
// キーフレームを 3 秒（90 フレーム）ごとに入れる。録画の HLS は 1080p をこの間隔で区切るため、
// 再生を始めたときと seek したときに最初に読む区切りが小さくなる。
args.push(
    '-global_quality', '24',
    '-bf', '2',
    '-g', '90',
    '-async_depth', '1',
    '-movflags', '+faststart',
);
// 出力ファイル
args.push(output);

void runWithProgress(ffmpeg, ffprobe, input, args);
