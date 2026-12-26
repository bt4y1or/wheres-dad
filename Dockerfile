FROM python:3.12-slim

WORKDIR /app
COPY server.py airports.py ./

ENV BIND_HOST=0.0.0.0
ENV PORT=8090

EXPOSE 8090
CMD ["python3", "server.py"]
