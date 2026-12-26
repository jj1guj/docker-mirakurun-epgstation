'use strict';

const execFile = require('child_process').execFile;
const http = require('http');
const spawn = require('child_process').spawn;
const path = require('path');

const ffmpeg = process.env.FFMPEG;
const ffprobe = process.env.FFPROBE;
const input = process.env.INPUT;
const output = process.env.OUTPUT;
const isDualMono = parseInt(process.env.AUDIOCOMPONENTTYPE, 10) === 2;
const analyzerHost = process.env.CM_ANALYZER_HOST || 'cm-analyzer';
const analyzerPort = parseInt(process.env.CM_ANALYZER_PORT || '3000', 10);
let activeChild = null;
let activeRequest = null;

const emitProgress = (percent, log) => {
    console.log(JSON.stringify({ type: 'progress', percent, log }));
};

const getMediaInfo = filePath => {
    return new Promise((resolve, reject) => {
        const args = [
            '-v', 'error',
            '-show_entries', 'stream=codec_type,avg_frame_rate,start_time,sample_rate:format=duration',
            '-of', 'json',
            filePath,
        ];
        execFile(ffprobe, args, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }

            try {
                const result = JSON.parse(stdout);
                const duration = parseFloat(result.format.duration);
                const videoStream = result.streams.find(stream => stream.codec_type === 'video');
                const audioStream = result.streams.find(stream => stream.codec_type === 'audio');
                const rateParts = videoStream.avg_frame_rate.split('/').map(Number);
                const frameRate = rateParts[0] / rateParts[1];
                const videoStartTime = parseFloat(videoStream.start_time);
                const audioStartTime = parseFloat(audioStream.start_time);
                const audioSampleRate = parseInt(audioStream.sample_rate, 10);
                const audioOffset = audioStartTime - videoStartTime;
                if (!Number.isFinite(duration) || !Number.isFinite(frameRate) || !Number.isFinite(audioOffset) || !Number.isSafeInteger(audioSampleRate) || duration <= 0 || frameRate <= 0 || audioSampleRate <= 0) {
                    throw new Error('Invalid media duration, frame rate, stream start time, or audio sample rate');
                }
                resolve({ duration, frameRate, videoStartTime, audioStartTime, audioOffset, audioSampleRate });
            } catch (error) {
                reject(error);
            }
        });
    });
};

const requestAnalysis = () => {
    return new Promise((resolve, reject) => {
        const channelName = process.env.CHANNELNAME || 'unknown';
        const recordedId = process.env.RECORDEDID || Date.now().toString(10);
        const sourceName = path.basename(input, path.extname(input));
        const body = JSON.stringify({
            input,
            jobName: `${channelName}_${recordedId}_${sourceName}`,
        });
        const request = http.request({
            hostname: analyzerHost,
            port: analyzerPort,
            path: '/analyze',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        }, response => {
            let responseBody = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                responseBody += chunk;
            });
            response.on('end', () => {
                activeRequest = null;
                try {
                    const result = JSON.parse(responseBody);
                    if (response.statusCode !== 200) {
                        throw new Error(`${result.error || 'CM analysis failed'}\n${result.log || ''}`);
                    }
                    resolve(result.ranges);
                } catch (error) {
                    reject(error);
                }
            });
        });
        activeRequest = request;
        request.on('error', error => {
            activeRequest = null;
            reject(error);
        });
        request.write(body);
        request.end();
    });
};

const validateRanges = (ranges, mediaInfo) => {
    if (!Array.isArray(ranges) || ranges.length === 0) {
        throw new Error('CM analyzer returned no ranges');
    }

    let previousEnd = -1;
    let retainedFrames = 0;
    for (const range of ranges) {
        if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start) {
            throw new Error('CM analyzer returned an invalid range');
        }
        if (range.start <= previousEnd) {
            throw new Error('CM analyzer returned overlapping ranges');
        }
        previousEnd = range.end;
        retainedFrames += range.end - range.start + 1;
    }

    const retainedDuration = retainedFrames / mediaInfo.frameRate;
    const retainedRatio = retainedDuration / mediaInfo.duration;
    if (retainedDuration < 5 || retainedRatio < 0.1 || retainedRatio > 1.05) {
        throw new Error(`Unsafe CM cut result: retained ratio ${(retainedRatio * 100).toFixed(1)}%`);
    }

    return retainedDuration;
};

const createFilterGraph = (ranges, mediaInfo) => {
    const filters = [];
    const concatInputs = [];
    const videoInputs = ranges.map((range, index) => `[videoSource${index}]`).join('');
    const audioInputs = ranges.map((range, index) => `[audioSource${index}]`).join('');
    const normalizeVideo = `hwdownload,format=nv12,setpts=PTS-${mediaInfo.videoStartTime.toFixed(6)}/TB,fps=fps=${mediaInfo.frameRate}:start_time=0`;
    const normalizeAudio = `asetpts=PTS-${mediaInfo.audioStartTime.toFixed(6)}/TB,aresample=async=1:first_pts=0`;

    if (ranges.length === 1) {
        filters.push(`[0:v:0]${normalizeVideo}[videoSource0]`);
        filters.push(`[0:a:0]${normalizeAudio}[audioSource0]`);
    } else {
        filters.push(`[0:v:0]${normalizeVideo},split=${ranges.length}${videoInputs}`);
        filters.push(`[0:a:0]${normalizeAudio},asplit=${ranges.length}${audioInputs}`);
    }

    const audioEncoderDelay = 1024 / mediaInfo.audioSampleRate;
    ranges.forEach((range, index) => {
        const videoStartTime = range.start / mediaInfo.frameRate;
        const videoEndTime = (range.end + 1) / mediaInfo.frameRate;
        const startTime = Math.max(0, range.start / mediaInfo.frameRate - mediaInfo.audioOffset + audioEncoderDelay);
        const endTime = (range.end + 1) / mediaInfo.frameRate - mediaInfo.audioOffset + audioEncoderDelay;
        filters.push(`[videoSource${index}]trim=start=${videoStartTime.toFixed(6)}:end=${videoEndTime.toFixed(6)},setpts=PTS-STARTPTS[v${index}]`);
        filters.push(`[audioSource${index}]atrim=start=${startTime.toFixed(6)}:end=${endTime.toFixed(6)},asetpts=PTS-STARTPTS[a${index}]`);
        concatInputs.push(`[v${index}][a${index}]`);
    });

    filters.push(`${concatInputs.join('')}concat=n=${ranges.length}:v=1:a=1[cutVideo][cutAudio]`);
    filters.push('[cutVideo]format=nv12,hwupload=extra_hw_frames=64,vpp_qsv=deinterlace=advanced:rate=frame:async_depth=1[video]');
    if (isDualMono) {
        filters.push('[cutAudio]channelsplit[FL][FR]');
    }

    return filters.join(';');
};

const runEncoder = (ranges, mediaInfo, retainedDuration) => {
    return new Promise((resolve, reject) => {
        const args = [
            '-y',
            '-fflags', '+discardcorrupt',
            '-err_detect', 'ignore_err',
            '-copyts',
            '-init_hw_device', 'vaapi=va:/dev/dri/renderD128',
            '-init_hw_device', 'qsv=qs@va',
            '-filter_hw_device', 'qs',
            '-hwaccel', 'qsv',
            '-hwaccel_device', 'qs',
            '-hwaccel_output_format', 'qsv',
            '-c:v', 'mpeg2_qsv',
            '-i', input,
            '-filter_complex', createFilterGraph(ranges, mediaInfo),
            '-map', '[video]',
            '-c:v', 'h264_qsv',
            '-r', mediaInfo.frameRate.toString(),
        ];

        if (isDualMono) {
            args.push(
                '-map', '[FL]',
                '-map', '[FR]',
                '-metadata:s:a:0', 'language=jpn',
                '-metadata:s:a:1', 'language=eng',
                '-ac', '1',
            );
        } else {
            args.push('-map', '[cutAudio]');
        }

        args.push(
            '-c:a', 'aac',
            '-global_quality', '24',
            '-bf', '2',
            '-async_depth', '1',
            '-movflags', '+faststart',
            output,
        );

        const child = spawn(ffmpeg, args);
        activeChild = child;
        let stderrBuffer = '';

        child.stderr.on('data', data => {
            process.stderr.write(data);
            stderrBuffer = (stderrBuffer + String(data)).slice(-8192);
            const lines = String(data).split(/[\r\n]+/);
            for (const line of lines) {
                const match = line.match(/fps=\s*(?<fps>\d+(?:\.\d+)?).*time=(?<time>\d+:[\.\d:]+).*speed=\s*(?<speed>\d+(?:\.\d+)?)x/);
                if (match === null) continue;

                const parts = match.groups.time.split(':').map(Number);
                const current = parts[0] * 3600 + parts[1] * 60 + parts[2];
                emitProgress(Math.max(0.01, Math.min(current / retainedDuration, 0.99)), `fps=${match.groups.fps} time=${match.groups.time} speed=${match.groups.speed}x`);
            }
        });
        child.on('error', reject);
        child.on('close', code => {
            activeChild = null;
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`FFmpeg exited with code ${code}\n${stderrBuffer}`));
            }
        });
    });
};

(async () => {
    try {
        const mediaInfo = await getMediaInfo(input);
        emitProgress(0.001, 'JoinLogoScp: analyzing CM boundaries');
        const ranges = await requestAnalysis();
        const retainedDuration = validateRanges(ranges, mediaInfo);
        emitProgress(0.01, `JoinLogoScp: retained ${retainedDuration.toFixed(1)} of ${mediaInfo.duration.toFixed(1)} seconds, audio offset ${mediaInfo.audioOffset.toFixed(3)} seconds, AAC delay ${(1024 / mediaInfo.audioSampleRate * 1000).toFixed(1)} ms`);
        await runEncoder(ranges, mediaInfo, retainedDuration);
        emitProgress(1, 'CM cut encode completed');
    } catch (error) {
        console.error(error.stack || error);
        process.exitCode = 1;
    }
})();

process.on('SIGINT', () => {
    if (activeRequest !== null) activeRequest.destroy();
    if (activeChild !== null) activeChild.kill('SIGINT');
});
