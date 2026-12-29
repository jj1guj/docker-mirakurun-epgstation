# 本番（yuna）への反映手順

設定（`docker-compose.yml`、`mirakurun/conf/`、`epgstation/config/`）と EPGStation 本体（submodule の `epgstation/EPGStation`）は、すべてこのリポジトリで管理する。
yuna では scp で個別にファイルを送らず、`git pull` で反映する。

- yuuki：開発機。イメージのビルドもここで行う
- yuna：本番機（i3-7100 / HD 630）

## 普段の反映

### 設定だけを変えたとき

```bash
# yuuki
git push

# yuna
cd ~/docker-mirakurun-epgstation
git pull --recurse-submodules
docker compose up -d --no-build
```

`config.yml` や enc スクリプトだけの変更なら、`docker compose restart epgstation` でも反映される。

### イメージの中身（EPGStation 本体、Dockerfile、cm-analyzer）を変えたとき

イメージは yuuki でビルドして yuna に送る（yuna ではビルドしない）。
自前でビルドするイメージは次の 2 つ。変えた方だけビルドして送ればよい。

| サービス | イメージ | 中身 |
|---|---|---|
| epgstation | `epgstation-local:v3` | `epgstation/`（EPGStation 本体、ffmpeg） |
| cm-analyzer | `cm-analyzer-local:latest` | `cm-analyzer/`（JoinLogoScp、tsreadex、server.mts） |

```bash
# yuuki（epgstation の例。cm-analyzer なら名前を置き換える）
docker compose build epgstation
docker save epgstation-local:v3 | gzip | ssh yuna 'gunzip | docker load'
git push

# yuna
cd ~/docker-mirakurun-epgstation
git pull --recurse-submodules
docker compose up -d --no-build
```

## 戻し方

v2 の構成（タグ `v2-last`）に戻す場合：

`v2-last` では設定ファイルが git の管理外なので、checkout すると `docker-compose.yml` や `epgstation/config` が消える。
移行時に取ったバックアップ（下の「v2 から v3 への移行」の 1）から戻す。
v3 で更新された DB も v2 では読めないので、移行前のダンプから戻す。

```bash
# yuna
cd ~/docker-mirakurun-epgstation
docker compose down
git checkout v2-last
tar xzf ~/epgstation-backup/files-v2.tar.gz
docker compose up -d mysql
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE epgstation"'
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < ~/epgstation-backup/epgstation-v2.sql
docker compose up -d --no-build
```

v2 のイメージ（`docker-mirakurun-epgstation-epgstation`）は yuna に残っているので、ビルドし直す必要はない。

## git の設定（clone ごとに 1 回）

```bash
git config submodule.recurse true            # pull / checkout で submodule も追従させる
git config push.recurseSubmodules on-demand  # 親の push 時に submodule のコミットも push する
```

## v2 から v3 への移行（初回のみ）

### 1. バックアップ（yuna）

v3 は起動時に DB のスキーマを更新し、v2 には戻せない。必ずダンプを取ってから進める。

```bash
cd ~/docker-mirakurun-epgstation
mkdir -p ~/epgstation-backup
docker compose exec -T mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --databases epgstation' > ~/epgstation-backup/epgstation-v2.sql
tar czf ~/epgstation-backup/files-v2.tar.gz \
  docker-compose.yml docker-compose.cm.yml epgstation/config epgstation/data epgstation/debian.Dockerfile \
  mirakurun/conf mirakurun/opt/bin/startup cm-analyzer/Dockerfile cm-analyzer/server.mts docs/cm-cut.md
ls -la ~/epgstation-backup
```

### 2. イメージを送る（yuuki）

```bash
docker compose build epgstation
docker save epgstation-local:v3 | gzip | ssh yuna 'gunzip | docker load'
```

### 3. リポジトリの切り替え（yuna）

yuna の clone は本家（l3tnun）の `v2` を指していて、設定ファイルは未追跡のまま置かれている。
`docker-compose.yml`・`epgstation/config/*`・`mirakurun/conf/*` は本家の `.gitignore` で無視されているので、checkout で上書きされる。
`cm-analyzer/`・`docs/cm-cut.md`・`mirakurun/opt/bin/startup` は無視されていない未追跡ファイルなので、`checkout -f` で上書きする。
どれも 2026-12-26 に yuuki の版と同じ内容であることを確認済み（違いは enc スクリプトの拡張子 `.js` → `.cjs` だけ）。

```bash
cd ~/docker-mirakurun-epgstation
docker compose stop epgstation cm-analyzer
git remote set-url origin https://github.com/jj1guj/docker-mirakurun-epgstation.git
git fetch origin
git config submodule.recurse true
git checkout -f -b jj1guj_develop --track origin/jj1guj_develop
git submodule update --init
rm docker-compose.cm.yml epgstation/config/*.js
git status --short
```

`epgstation/config/*.js` は `.cjs` に改名する前の古いスクリプト（ignore 対象なので checkout では消えない）。

### 4. 起動（yuna）

```bash
docker compose up -d --no-build
docker compose logs -f epgstation
```

DB のスキーマ更新（`AddRuleBS4K` など）が走り、Web 画面が開けば完了。
録画・ライブ視聴・エンコード（H.264、H.264 CM Cut）が動くことを確かめる。
