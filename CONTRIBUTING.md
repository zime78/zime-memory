# 개발 및 테스트

Node.js 26과 npm이 필요합니다. Docker 통합 테스트에는 Docker Compose, Bash, OpenSSL, Python 3도 필요합니다.

```sh
npm ci
npm run build
npm run typecheck:test
npm test
```

`npm run test:public`은 Git에 스테이징된 파일을 별도 임시 폴더로 내보내 Docker에서 실행합니다. 컨테이너 하나로 설치하고, API 인증, 임베딩과 의미 검색, 강제 종료 후 복구, 재시작 후 조회, 삭제를 검증합니다.
