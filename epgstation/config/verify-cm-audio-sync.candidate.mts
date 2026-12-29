// verify-cm-audio-sync.mts の、enc-cm.candidate.mts 用（未検証）。元の録画の映像の開始のずれも考えて比べる。
// CM カットの出力が元の録画と音ずれしていないかを、範囲ごとに音声の波形と映像のフレームを比べて確かめる。
// SOURCE（元の録画）、OUTPUT（CM カットの出力）、TRIM_FILE（JoinLogoScp の Trim）を環境変数で渡して手で動かす。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

interface ProbeStream {
    codec_type: string;
    avg_frame_rate: string;
    start_time: string;
}

const ffmpeg = process.env.FFMPEG || '/usr/local/bin/ffmpeg';
const ffprobe = process.env.FFPROBE || '/usr/local/bin/ffprobe';
const source = process.env.SOURCE;
const output = process.env.OUTPUT;
const trimFile = process.env.TRIM_FILE;
const sampleRate = 1000;
const probeDuration = 10;
const searchRadius = 1;
const videoWidth = 160;
const videoHeight = 90;
const videoFrameSize = videoWidth * videoHeight;

if (!source || !output || !trimFile) {
    throw new Error('SOURCE, OUTPUT, and TRIM_FILE are required');
}

const media = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,avg_frame_rate,start_time:format=start_time',
    '-of', 'json',
    source,
], { encoding: 'utf8' })) as { streams: ProbeStream[]; format: { start_time: string } };
// 映像か音声が無ければ、下で読むときの例外で止める。
const videoStream = media.streams.find(stream => stream.codec_type === 'video')!;
const audioStream = media.streams.find(stream => stream.codec_type === 'audio')!;
const rateParts = videoStream.avg_frame_rate.split('/').map(Number);
const frameRate = (rateParts[0] ?? NaN) / (rateParts[1] ?? NaN);
const formatStartTime = parseFloat(media.format.start_time);
const videoStartTime = parseFloat(videoStream.start_time);
const audioOffset = parseFloat(audioStream.start_time) - parseFloat(videoStream.start_time);
const sourceVideoSeekOffset = videoStartTime - formatStartTime;

const ranges: { start: number; end: number }[] = [];
const trimPattern = /Trim\(\s*(\d+)\s*,\s*(\d+)\s*\)/g;
const trimContent = fs.readFileSync(trimFile, 'utf8');
let trimMatch: RegExpExecArray | null;
while ((trimMatch = trimPattern.exec(trimContent)) !== null) {
    ranges.push({ start: Number(trimMatch[1]), end: Number(trimMatch[2]) });
}
if (ranges.length === 0) throw new Error('No Trim ranges found');

const extractAudio = (filePath: string, start: number, duration: number): Int16Array => {
    const data = execFileSync(ffmpeg, [
        '-v', 'error',
        '-ss', Math.max(0, start).toFixed(6),
        '-i', filePath,
        '-map', '0:a:0',
        '-t', duration.toFixed(6),
        '-ac', '1',
        '-ar', sampleRate.toString(10),
        '-f', 's16le',
        'pipe:1',
    ], { maxBuffer: 16 * 1024 * 1024 });
    const samples = new Int16Array(data.length / 2);
    for (let index = 0; index < samples.length; index++) {
        samples[index] = data.readInt16LE(index * 2);
    }
    return samples;
};

const correlate = (reference: Int16Array, candidate: Int16Array): { delay: number; score: number } => {
    let bestOffset = 0;
    let bestScore = -Infinity;
    const searchSamples = Math.round(searchRadius * sampleRate);

    for (let offset = 0; offset <= searchSamples * 2; offset++) {
        let dot = 0;
        let referenceEnergy = 0;
        let candidateEnergy = 0;
        const length = Math.min(reference.length, candidate.length - offset);
        for (let index = 0; index < length; index++) {
            const referenceValue = reference[index] ?? NaN;
            const candidateValue = candidate[index + offset] ?? NaN;
            dot += referenceValue * candidateValue;
            referenceEnergy += referenceValue * referenceValue;
            candidateEnergy += candidateValue * candidateValue;
        }
        const score = dot / Math.sqrt(referenceEnergy * candidateEnergy);
        if (score > bestScore) {
            bestScore = score;
            bestOffset = offset;
        }
    }

    return {
        delay: searchRadius - bestOffset / sampleRate,
        score: bestScore,
    };
};

const extractVideoFrame = (filePath: string, position: number): Buffer => {
    return execFileSync(ffmpeg, [
        '-v', 'error',
        '-ss', Math.max(0, position).toFixed(6),
        '-i', filePath,
        '-map', '0:v:0',
        '-frames:v', '1',
        '-vf', `scale=${videoWidth}:${videoHeight},format=gray`,
        '-f', 'rawvideo',
        'pipe:1',
    ], { maxBuffer: videoFrameSize * 2 });
};

const extractVideoFrames = (filePath: string, start: number, duration: number): Buffer => {
    return execFileSync(ffmpeg, [
        '-v', 'error',
        '-ss', Math.max(0, start).toFixed(6),
        '-i', filePath,
        '-map', '0:v:0',
        '-t', duration.toFixed(6),
        '-vf', `scale=${videoWidth}:${videoHeight},format=gray`,
        '-f', 'rawvideo',
        'pipe:1',
    ], { maxBuffer: Math.ceil(duration * frameRate + 10) * videoFrameSize });
};

const findVideoOffset = (reference: Buffer, candidates: Buffer): { offset: number; error: number } => {
    let bestFrame = 0;
    let bestError = Infinity;
    const frameCount = Math.floor(candidates.length / videoFrameSize);

    for (let frame = 0; frame < frameCount; frame++) {
        let error = 0;
        const frameOffset = frame * videoFrameSize;
        for (let pixel = 0; pixel < videoFrameSize; pixel++) {
            const difference = (reference[pixel] ?? NaN) - (candidates[frameOffset + pixel] ?? NaN);
            error += difference * difference;
        }
        if (error < bestError) {
            bestError = error;
            bestFrame = frame;
        }
    }

    return {
        offset: bestFrame / frameRate - searchRadius,
        error: bestError / videoFrameSize,
    };
};

console.log(`source audio offset: ${audioOffset.toFixed(6)} seconds`);
let outputRangeStart = 0;
for (const [index, range] of ranges.entries()) {
    const rangeDuration = (range.end - range.start + 1) / frameRate;
    const positionInRange = Math.min(5, rangeDuration / 2);
    const outputPosition = outputRangeStart + positionInRange;
    const expectedSourceAudioPosition = range.start / frameRate - audioOffset + positionInRange;
    const outputAudio = extractAudio(output, outputPosition, probeDuration);
    const sourceAudio = extractAudio(
        source,
        expectedSourceAudioPosition - searchRadius,
        probeDuration + searchRadius * 2,
    );
    const audioResult = correlate(outputAudio, sourceAudio);
    const expectedSourceVideoPosition = range.start / frameRate + positionInRange + sourceVideoSeekOffset;
    const outputVideo = extractVideoFrame(output, outputPosition);
    const sourceVideo = extractVideoFrames(
        source,
        expectedSourceVideoPosition - searchRadius,
        searchRadius * 2 + 1,
    );
    const videoResult = findVideoOffset(outputVideo, sourceVideo);
    const avDelay = audioResult.delay + videoResult.offset;
    console.log(
        `range ${index + 1}: output=${outputPosition.toFixed(3)}s ` +
        `audio=${(audioResult.delay * 1000).toFixed(0)}ms ` +
        `video=${(videoResult.offset * 1000).toFixed(0)}ms ` +
        `av-delay=${(avDelay * 1000).toFixed(0)}ms ` +
        `audio-correlation=${audioResult.score.toFixed(3)} video-mse=${videoResult.error.toFixed(1)}`,
    );
    outputRangeStart += rangeDuration;
}