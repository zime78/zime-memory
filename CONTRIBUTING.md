# 개발 및 테스트

빌드에는 Node.js 26, npm, Bash가 필요합니다. Docker 통합 테스트에는 Docker Compose, OpenSSL, Python 3도 필요합니다.

```sh
npm ci
npm run build
npm run typecheck:test
npm test
```

`npm run build`는 `dist/cli/main.js`와 `dist/skills/zime-memory/`의 스킬 문서·실행기를 생성합니다. 스킬 원본은 `.agents/skills/zime-memory/`에 있습니다.

`npm run test:public`은 Git 인덱스의 파일을 별도 임시 폴더로 내보내 검증합니다. Docker 컨테이너 하나로 설치해 스킬 생성·프로젝트 설치·실행기 조회를 확인합니다. API 인증, 의미 검색, 재시작과 강제 종료 뒤 데이터 보존, 삭제도 검사합니다.
