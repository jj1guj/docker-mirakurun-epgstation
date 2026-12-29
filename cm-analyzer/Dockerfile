ARG AVISYNTH_IMAGE=ghcr.io/tobitti0/docker-avisynthplus:8.0.1-ubuntu2404
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS node

FROM ${AVISYNTH_IMAGE} AS build

ARG DEBIAN_FRONTEND=noninteractive
ARG TRIALSET_REF=aabb505
# chapter_exe（L-SMASH Works）が読めない TS から映像・主音声以外を取りのぞくのに使う（server.mts）
ARG TSREADEX_REF=a82528ccb698fcd07b4da1bb2243e63d685c34a7

ENV TZ=Asia/Tokyo

RUN apt-get update && \
    apt-get install --no-install-recommends -y ca-certificates git make gcc g++ libboost-all-dev && \
    update-ca-certificates && \
    git clone --recursive https://github.com/tobitti0/JoinLogoScpTrialSetLinux.git /tmp/trialset && \
    cd /tmp/trialset && \
    git checkout "${TRIALSET_REF}" && \
    git submodule update --init --recursive && \
    cd modules/chapter_exe/src && \
    make && \
    mv chapter_exe /tmp/trialset/modules/join_logo_scp_trial/bin/ && \
    cd /tmp/trialset/modules/join_logo_scp/src && \
    make && \
    mv join_logo_scp /tmp/trialset/modules/join_logo_scp_trial/bin/ && \
    mv /tmp/trialset/modules/join_logo_scp_trial /join_logo_scp_trial && \
    git clone https://github.com/xtne6f/tsreadex.git /tmp/tsreadex && \
    cd /tmp/tsreadex && \
    git checkout "${TSREADEX_REF}" && \
    make && \
    mv tsreadex /join_logo_scp_trial/bin/

FROM ${AVISYNTH_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive

ENV HOME=/root \
    TZ=Asia/Tokyo

WORKDIR /join_logo_scp_trial

COPY --from=build /join_logo_scp_trial /join_logo_scp_trial
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY server.mts /usr/local/bin/cm-analyzer-server.mts

RUN apt-get update && \
    apt-get install --no-install-recommends -y libboost-filesystem-dev libboost-program-options-dev libboost-system-dev && \
    mkdir -p result /work && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

EXPOSE 3000

ENTRYPOINT ["node", "/usr/local/bin/cm-analyzer-server.mts"]
