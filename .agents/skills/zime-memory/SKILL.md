---
name: zime-memory
description: 사용자가 작업 결정이나 참고 메모를 저장하거나 다시 찾으려 할 때, 공유 zime-memory CLI로 일반 메모를 읽고 씁니다.
---

# zime-memory

현재 작업 폴더의 `./zime-memory`를 사용한다. 다른 프로젝트에서는 사용자가 `ZIME_MEMORY_CLI`에 설정한 실행 파일 경로를 명령 앞부분에 사용한다. 코드 수정, 도구 교체, 세션 재시작 이후에도 같은 설치를 선택하면 같은 저장소를 쓴다.

## 도움말

사용자가 help, --help, -h, 도움말을 요청하면 아래 명령의 사용법만 설명한다.

<!-- skill-help-contract:v1 -->

## 조회와 저장

- 이전 결정이나 이유를 찾을 때는 먼저 `./zime-memory --json search --query "찾을 내용" --store general`을 실행한다. 결과가 있으면 내용을 확인하고 현재 결정과 뒤섞지 않는다.
- 검색 결과의 ID를 사용해 `./zime-memory --json get MEMORY_ID`로 원문을 확인한다.
- 사용자가 저장을 요청하면 `./zime-memory --json save --content "결정과 이유를 담은 메모" --store general`을 실행한다. 반환된 ID를 알려 준다.
- 방금 쓴 메모를 다른 도구에서 곧바로 찾아야 하면 `save` 뒤에 `--compact --wait-sync`를 사용하고, `reembedStatus`가 `synced`인지 확인한다. `pending`이면 검색 가능해질 때까지 기다리고, 완료 상태를 추측하지 않는다.
- 세션 전체, 로그인 정보, 인증 키, 실제 비밀번호는 메모에 넣지 않는다. 사용자가 지목한 일반 메모만 수정하거나 삭제한다.

설치 여부가 불확실하면 ./zime-memory ps를 이용해 상태를 확인한다. 처음 사용하는 환경이라면 README의 시작하기 절을 안내한다.
