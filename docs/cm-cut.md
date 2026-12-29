# Optional CM cut encoding

This integration adds `H.264 CM Cut` as an optional EPGStation encode profile. It uses JoinLogoScpTrialSetLinux to detect retained program ranges and the existing FFmpeg 7.0/QSV stack to create the MP4.

The isolated analyzer image uses Ubuntu 24.04, Node.js 24, FFmpeg 8.0.1, and AviSynth+ 3.7.5. This runtime supports JoinLogoScp analysis; EPGStation output encoding continues to use the existing FFmpeg 7.0/QSV image.

The normal `H.264` and `H.264 Software (rollback)` profiles are unchanged.

CM analysis runs without station logo data. `chapter_exe` detects silence and scene changes, then JoinLogoScp uses its logo-less 15-second-unit inference to produce retained ranges. The analyzer does not run `logoframe` or remove the station watermark from the video.

## Important limitations

- CM detection is heuristic and can remove program content.
- Source TS retention is controlled by EPGStation's `Delete original after encoding` setting. The CM analyzer and encoder do not override that choice.
- The CM-cut profile does not preserve subtitles because subtitle timestamps cannot be safely reconstructed from multiple cut ranges.
- Video decoding, range concatenation, and deinterlacing are CPU operations in this profile. H.264 encoding is performed by Intel QSV.
- Only one CM analysis runs at a time. EPGStation is already configured for one concurrent encode.

## Deploy to yuna

The Compose file, `epgstation/config/`, and `cm-analyzer/` are tracked in this repository. Build the analyzer image (`cm-analyzer-local:latest`) on `yuuki`, send it to `yuna`, and deploy with `git pull` as described in [deploy.md](deploy.md). Do not build on `yuna`.

```bash
# yuuki
docker compose build cm-analyzer
docker save cm-analyzer-local:latest | gzip | ssh yuna 'gunzip | docker load'

# yuna
cd ~/docker-mirakurun-epgstation && git pull --recurse-submodules && docker compose up -d --no-build
```

The CM analyzer is part of `docker-compose.yml`, so subsequent startup uses the normal `docker compose up -d --no-build` command.

When `chapter_exe` fails on a recording (L-SMASH Works can crash while indexing streams with data broadcasting or an empty secondary audio track), the analyzer retries once with a copy filtered by `tsreadex` that keeps only the video and the main audio. `tsreadex` does not repacketize the video, so frame numbers stay identical to the original recording.

`enc-cm.mts` and `verify-cm-audio-sync.cjs` are the versions running on `yuna`. `enc-cm.candidate.mts` and `verify-cm-audio-sync.candidate.cjs` are an untested alternative that decodes MPEG-2 in software so that cut frames match JoinLogoScp's LWLibav frame numbers on damaged streams. Try them only if audio/video drift appears in CM-cut output.

## Verify the analyzer

```bash
ssh yuna 'cd ~/docker-mirakurun-epgstation && docker compose ps && docker compose exec -T cm-analyzer node -e '\''require("http").get("http://127.0.0.1:3000/health",r=>r.pipe(process.stdout))'\'''
```

Expected health response:

```json
{"status":"ok","busy":false}
```

## Use from EPGStation

1. Reload the EPGStation page after deployment.
2. Edit a reservation or rule.
3. Select `H.264 CM Cut` as an encode mode.
4. Choose whether to delete the original file according to your retention policy, as with the other encode profiles.
5. When first evaluating a station, retaining the original TS makes it possible to compare it with the CM-cut MP4.

The same profile can be selected from manual encoding for an existing recording. This is the recommended first test because it cannot affect an upcoming reservation.

## Inspect a result

Analysis artifacts remain under:

```text
cm-analyzer/result/<station>_<recorded-id>_<source>/
```

Useful files:

- `obs_cut.avs`: retained `Trim(start,end)` frame ranges
- `obs_jlscp.txt`: JoinLogoScp program-structure analysis
- `obs_chapterexe.txt`: silence and scene-change detection result

Container logs:

```bash
ssh yuna 'cd ~/docker-mirakurun-epgstation && docker compose logs --tail=200 cm-analyzer epgstation'
```

The encoder rejects empty, overlapping, malformed, extremely short, or implausibly long retained ranges. Detection or validation failure leaves the source TS untouched and marks the encode as failed.

## Roll back

Select the normal `H.264` profile for reservations. To stop the analyzer service:

```bash
ssh yuna 'cd ~/docker-mirakurun-epgstation && docker compose stop cm-analyzer'
```

Removing the `H.264 CM Cut` item from `epgstation/config/config.yml` and restarting EPGStation removes it from the UI. Existing normal encoders are independent of the analyzer.
