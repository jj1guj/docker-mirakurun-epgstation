'use strict';

const execFileSync = require('child_process').execFileSync;
const fs = require('fs');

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
], { encoding: 'utf8' }));
const videoStream = media.streams.find(stream => stream.codec_type === 'video');
const audioStream = media.streams.find(stream => stream.codec_type === 'audio');
const rateParts = videoStream.avg_frame_rate.split('/').map(Number);
const frameRate = rateParts[0] / rateParts[1];
const formatStartTime = parseFloat(media.format.start_time);
const videoStartTime = parseFloat(videoStream.start_time);
const audioOffset = parseFloat(audioStream.start_time) - parseFloat(videoStream.start_time);
const sourceVideoSeekOffset = videoStartTime - formatStartTime;

const ranges = [];
const trimPattern = /Trim\(\s*(\d+)\s*,\s*(\d+)\s*\)/g;
const trimContent = fs.readFileSync(trimFile, 'utf8');
let trimMatch;
while ((trimMatch = trimPattern.exec(trimContent)) !== null) {
    ranges.push({ start: Number(trimMatch[1]), end: Number(trimMatch[2]) });
}
if (ranges.length === 0) throw new Error('No Trim ranges found');

const extractAudio = (filePath, start, duration) => {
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

const correlate = (reference, candidate) => {
    let bestOffset = 0;
    let bestScore = -Infinity;
    const searchSamples = Math.round(searchRadius * sampleRate);

    for (let offset = 0; offset <= searchSamples * 2; offset++) {
        let dot = 0;
        let referenceEnergy = 0;
        let candidateEnergy = 0;
        const length = Math.min(reference.length, candidate.length - offset);
        for (let index = 0; index < length; index++) {
            const referenceValue = reference[index];
            const candidateValue = candidate[index + offset];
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

const extractVideoFrame = (filePath, position) => {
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

const extractVideoFrames = (filePath, start, duration) => {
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

const findVideoOffset = (reference, candidates) => {
    let bestFrame = 0;
    let bestError = Infinity;
    const frameCount = Math.floor(candidates.length / videoFrameSize);

    for (let frame = 0; frame < frameCount; frame++) {
        let error = 0;
        const frameOffset = frame * videoFrameSize;
        for (let pixel = 0; pixel < videoFrameSize; pixel++) {
            const difference = reference[pixel] - candidates[frameOffset + pixel];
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
for (let index = 0; index < ranges.length; index++) {
    const range = ranges[index];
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