# Cutroom

[브라우저에서 영상 편집](https://choimagon.github.io/simple_video_editor/)

영상을 불러와 타임라인에서 구간을 자르고, 순서와 배속을 바꾼 뒤 MP4로 저장할 수 있습니다. 웹 버전은 브라우저에서 영상을 처리합니다. 편집 중에는 탭을 열어두세요.

## 로컬 실행

Node.js와 FFmpeg(`ffmpeg`, `ffprobe`)를 설치한 뒤 `npm start`를 실행하고 [로컬 편집기](http://127.0.0.1:4173/)를 엽니다.

## 정적 사이트 빌드

`npm ci`와 `npm run build`로 `dist/`에 웹 버전을 생성합니다. GitHub Actions가 `main` 브랜치를 GitHub Pages에 배포합니다.

웹 버전은 [ffmpeg.wasm 0.12.15](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/v12.15)과 [단일 스레드 코어 0.12.10의 소스 및 빌드 스크립트](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/v0.12.10)를 사용합니다. 라이선스는 `licenses/`에 있습니다.
