// CM カットのエンコードが終わったら、サムネイルを CM カット後の動画から作り直す。
// EPGStation の encodingFinishCommand から呼ばれる。
import http from 'node:http';

const mode = process.env.MODE;
const recordedId = parseInt(process.env.RECORDEDID ?? '', 10);
const videoFileId = parseInt(process.env.VIDEOFILEID ?? '', 10);
const port = parseInt(process.env.EPGSTATION_PORT || '8888', 10);

const request = (method: string, requestPath: string): Promise<string> => {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: requestPath,
            method,
        }, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => {
                body += chunk;
            });
            response.on('end', () => {
                const status = response.statusCode ?? 0;
                if (status < 200 || status >= 300) {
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

const getThumbnailIds = async (): Promise<unknown[]> => {
    const body = await request('GET', `/api/recorded/${recordedId}?isHalfWidth=false`);
    const recorded = JSON.parse(body) as { thumbnails?: unknown };
    return Array.isArray(recorded.thumbnails) ? recorded.thumbnails : [];
};

const wait = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));

(async () => {
    if (mode !== 'H.264 CM Cut') return;
    if (!Number.isSafeInteger(recordedId) || !Number.isSafeInteger(videoFileId)) {
        throw new Error('RECORDEDID or VIDEOFILEID is invalid');
    }

    const previousThumbnailIds = await getThumbnailIds();
    await request('POST', `/api/thumbnails/videos/${videoFileId}`);

    let replacementThumbnailId: unknown = null;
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
})().catch((error: unknown) => {
    console.error((error instanceof Error && error.stack) || error);
    process.exitCode = 1;
});
