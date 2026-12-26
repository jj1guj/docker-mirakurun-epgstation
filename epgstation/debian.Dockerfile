# EPGStation v3 を submodule（./EPGStation）からビルドし、Debian bookworm の上で動かす。
# 公式の v3 イメージは trixie ベースで、HD 630（Kaby Lake）の QSV に要る libmfx が無い。
# そのため土台は bookworm のままにして、ffmpeg 7.0 + libmfx + non-free iHD の構成を v2 から引き継ぐ。
# ビルドの段階分けは EPGStation/Dockerfile.debian（本家）に倣っている。

ARG NODE_IMAGE=node:24-bookworm-slim

# --- client（Web UI）の bundle。client/ だけで完結する ---
FROM ${NODE_IMAGE} AS client-builder
WORKDIR /app/client
COPY EPGStation/client/package*.json /app/client/
RUN --mount=type=cache,target=/root/.npm npm ci --loglevel=info \
    --fetch-retries=10 --fetch-retry-mintimeout=100000 --fetch-retry-maxtimeout=600000
COPY EPGStation/client/ /app/client/
RUN npm run bundle

# --- server の依存。better-sqlite3 / fs-ext は native addon なので最終 stage と同じ bookworm でビルドする ---
FROM ${NODE_IMAGE} AS server-deps
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && \
    apt-get install -y --no-install-recommends build-essential python3 && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY EPGStation/package*.json /app/
ENV DOCKER="YES"
# node-gyp に Node の header を nodejs.org から取りに行かせず、イメージ内のものを使わせる
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN --mount=type=cache,target=/root/.npm npm ci --loglevel=info \
    --fetch-retries=10 --fetch-retry-mintimeout=100000 --fetch-retry-maxtimeout=600000

# --- server の compile ---
FROM ${NODE_IMAGE} AS server-builder
WORKDIR /app
COPY EPGStation/package.json EPGStation/tsconfig.json EPGStation/api.d.ts /app/
COPY EPGStation/src/ /app/src/
RUN --mount=type=bind,from=server-deps,source=/app/node_modules,target=/app/node_modules \
    npm run compile

# --- 本番用の依存（devDependencies を除く） ---
FROM ${NODE_IMAGE} AS server-prod-deps
WORKDIR /app
COPY EPGStation/package*.json /app/
COPY --from=server-deps /app/node_modules /app/node_modules/
RUN npm prune --omit=dev

# --- 最終イメージ ---
FROM ${NODE_IMAGE}

ENV LIBVA_DRIVER_NAME=iHD
ENV DEV="make gcc git g++ automake curl wget autoconf build-essential libass-dev libfreetype6-dev libmfx-dev libsdl1.2-dev libtheora-dev libtool libva-dev libvdpau-dev libvorbis-dev libxcb1-dev libxcb-shm0-dev libxcb-xfixes0-dev pkg-config texinfo zlib1g-dev"
ENV FFMPEG_VERSION=7.0

# ffmpeg のビルド（v2 の debian.Dockerfile と同じ内容）。
# EPGStation のソースより先に置き、EPGStation だけを変えたときはこの層をキャッシュから使う。
RUN echo "deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] http://deb.debian.org/debian bookworm non-free" > /etc/apt/sources.list.d/non-free.list && \
    apt-get update && \
    apt-get -y install $DEV && \
    apt-get -y install yasm libx264-dev libmp3lame-dev libopus-dev libvpx-dev && \
    apt-get -y install libx265-dev libnuma-dev && \
    apt-get -y install libasound2 libass9 libvdpau1 libva-x11-2 libva-drm2 libxcb-shm0 libxcb-xfixes0 libxcb-shape0 libvorbisenc2 libtheora0 libaribb24-dev && \
    apt-get -y install intel-media-va-driver-non-free libmfx1 libva2 && \
    \
    #ffmpeg build
    mkdir /tmp/ffmpeg_sources && \
    cd /tmp/ffmpeg_sources && \
    curl -fsSL http://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.bz2 | tar -xj --strip-components=1 && \
    ./configure \
    --prefix=/usr/local \
    --disable-shared \
    --pkg-config-flags=--static \
    --enable-gpl \
    --enable-libass \
    --enable-libfreetype \
    --enable-libmp3lame \
    --enable-libopus \
    --enable-libtheora \
    --enable-libvorbis \
    --enable-libvpx \
    --enable-libx264 \
    --enable-libx265 \
    --enable-version3 \
    --enable-libaribb24 \
    --enable-libmfx \
    --enable-nonfree \
    --enable-vaapi \
    --disable-debug \
    --disable-doc \
    && \
    make -j$(nproc) && \
    make install && \
    \
    # 不要なパッケージを削除
    apt-get -y remove $DEV && \
    apt-get autoremove -y && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* && \
    rm -rf /tmp/*

# EPGStation 本体。実行時に読むファイル（api.yml、img、config の template など）は丸ごとコピーし、
# 依存とビルド成果物を各 stage から重ねる（除外は ../.dockerignore の EPGStation/ 節）。
COPY EPGStation/ /app/
COPY --from=server-prod-deps /app/node_modules /app/node_modules/
COPY --from=server-builder /app/dist /app/dist/
COPY --from=client-builder /app/client/dist /app/client/dist/

EXPOSE 8888
WORKDIR /app
ENTRYPOINT ["npm"]
CMD ["start"]
