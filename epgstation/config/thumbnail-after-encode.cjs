'use strict';

const http = require('http');

const mode = process.env.MODE;
const recordedId = parseInt(process.env.RECORDEDID, 10);
const videoFileId = parseInt(process.env.VIDEOFILEID, 10);
const port = parseInt(process.env.EPGSTATION_PORT || '8888', 10);

const request = (method, requestPath) => {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: requestPath,
            method,
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => {
                if (response.statusCode < 200 || response.statusCode >= 300) {
                    reject(new Error(`${method} ${requestPath} returned ${response.statusCode}: ${body}`));
                    return;
                }
                resolve(body);
            });
        });
        req.on('error', reject);
        req.end();
    });
};

const getThumbnailIds = async () => {
    const body = await request('GET', `/api/recorded/${recordedId}?isHalfWidth=false`);
    const recorded = JSON.parse(body);
    return Array.isArray(recorded.thumbnails) ? recorded.thumbnails : [];
};

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

(async () => {
    if (mode !== 'H.264 CM Cut') return;
    if (!Number.isSafeInteger(recordedId) || !Number.isSafeInteger(videoFileId)) {
        throw new Error('RECORDEDID or VIDEOFILEID is invalid');
    }

    const previousThumbnailIds = await getThumbnailIds();
    await request('POST', `/api/thumbnails/videos/${videoFileId}`);

    let replacementThumbnailId = null;
    for (let attempt = 0; attempt < 60; attempt++) {
        await wait(500);
        const thumbnailIds = await getThumbnailIds();
        replacementThumbnailId = thumbnailIds.find(id => !previousThumbnailIds.includes(id));
        if (typeof replacementThumbnailId !== 'undefined') break;
    }

    if (!Number.isSafeInteger(replacementThumbnailId)) {
        throw new Error('Timed out waiting for the CM-cut thumbnail');
    }

    for (const thumbnailId of previousThumbnailIds) {
        await request('DELETE', `/api/thumbnails/${thumbnailId}`);
    }
})().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});