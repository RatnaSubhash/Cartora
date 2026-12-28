FROM postgres:17-alpine
RUN apk add --no-cache openssl
COPY backup.sh /backup.sh
ENTRYPOINT ["sh", "/backup.sh"]
CMD ["every", "3600"]
