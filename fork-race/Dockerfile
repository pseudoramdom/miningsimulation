# syntax=docker/dockerfile:1
ARG SITE_SOURCE=compile
FROM --platform=$BUILDPLATFORM emscripten/emsdk:4.0.23@sha256:86537645c51e44899812d29820ee3b64b96c321ebb2aba4416a04ceeb1bcde62 AS compile
WORKDIR /src/fork-race
COPY LICENSE xoroshiro128++.h /src/
COPY fork-race/fork_race.cpp fork-race/fork_race.h fork-race/fork_race_options.h fork-race/build-wasm.sh fork-race/build-static.sh ./
COPY fork-race/web/ web/
COPY fork-race/scripts/embed_study.py fork-race/scripts/study_data.py scripts/
COPY fork-race/experiments/relay-incentives/results/*.csv fork-race/experiments/relay-incentives/results/replays.json experiments/relay-incentives/results/
COPY fork-race/experiments/baseline/*.json experiments/baseline/
RUN ./build-static.sh
COPY fork-race/scripts/package-standalone.py fork-race/scripts/offline_worker.py scripts/
RUN python3 scripts/package-standalone.py --output /site/index.html

FROM scratch AS web-export
COPY --from=compile /src/fork-race/dist/ /

FROM scratch AS prebuilt
COPY fork-race/standalone/index.html /site/index.html

FROM ${SITE_SOURCE} AS assets

FROM nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
COPY fork-race/docker/fork-race.conf /etc/nginx/conf.d/default.conf
COPY --from=assets --chmod=644 /site/index.html /srv/fork-race/index.html
