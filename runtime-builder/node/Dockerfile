FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git unzip xz-utils tar bzip2 file binutils \
    build-essential clang lld llvm make cmake ninja-build pkg-config \
    python3 patch \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src/runtime-builder/node
COPY . .
RUN chmod +x build.sh
ENTRYPOINT ["./build.sh"]
