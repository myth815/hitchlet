FROM ubuntu:24.04 AS build
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      adwaita-icon-theme binutils dbus-daemon e2fsprogs fonts-dejavu-core gcc libc6-dev librsvg2-bin librsvg2-common openbox pcmanfm tint2 tigervnc-standalone-server tigervnc-tools x11-utils x11-xkb-utils xauth xfonts-base xterm
ARG DESKTOP=basic
COPY profiles/install.sh /desktop-install.sh
RUN /bin/sh /desktop-install.sh "$DESKTOP"
COPY . /recipe
RUN /bin/sh /recipe/build.sh "$DESKTOP"

FROM scratch
COPY --from=build /output/ /
