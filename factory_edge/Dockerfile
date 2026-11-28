ARG BUILD_FROM
FROM $BUILD_FROM

RUN apk add --no-cache nodejs

COPY edge-deployer/ /app/deploy/edge-deployer/src/
COPY src/ /app/deploy/ha-addon/src/
COPY run.sh /run.sh
RUN chmod a+x /run.sh

# The base image's s6 init strips the environment, including SUPERVISOR_TOKEN, from CMD.
ENTRYPOINT ["/run.sh"]
