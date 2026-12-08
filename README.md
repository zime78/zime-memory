# zime-memory

Claude Code에서 저장한 작업 결정이나 참고 자료를 Codex처럼 다른 도구에서도 다시 찾을 수 있는 개인 메모리입니다. 터미널에서 텍스트를 저장하고, 원래 문장과 다른 표현으로 의미 검색을 할 수 있습니다.

REST API, 임베딩 워커, Qdrant는 Docker 컨테이너 하나에서 실행됩니다. CLI는 같은 컴퓨터에서 실행하거나 별도 서버의 API에 연결할 수 있습니다.

## 시작하기

| 설치 방식 | 서버가 실행되는 곳 | 작업 컴퓨터에서 할 일 |
| --- | --- | --- |
| [로컬 Docker 설치](#로컬-docker-설치) | 내 작업 컴퓨터 | Docker를 시작하고 내장 CLI 사용 |
| [별도 서버와 클라이언트](#별도-서버-설치) | SSH로 접속할 수 있는 서버 | [Node.js CLI 설치 후 SSH로 연결](#클라이언트-설치와-서버-연결) |

[서버 구성](#서버-구성) · [앱과 서버의 통신 흐름](#앱과-서버의-통신-흐름) · [파일 구조](#파일-구조)

## 로컬 Docker 설치

작업 컴퓨터에 Git, Docker와 Docker Compose, Bash, OpenSSL이 필요합니다. macOS에서는 Docker Desktop을 먼저 실행하세요. CLI도 컨테이너 안에서 실행되므로 작업 컴퓨터에 Node.js를 설치할 필요가 없습니다.

```sh
git clone https://github.com/zime78/zime-memory.git "$HOME/zime-memory-v4"
cd "$HOME/zime-memory-v4"
./zime-memory up
export ZIME_MEMORY_CLI="$PWD/zime-memory"
"$ZIME_MEMORY_CLI" --json count --store general
```

첫 실행에는 이미지를 빌드하고 로컬 임베딩 모델을 다운로드합니다. `count` 응답의 `total`에 메모 개수가 표시되면 [메모 저장과 검색](#메모-저장과-검색)을 시작할 수 있습니다.

## 별도 서버 설치

서버에 Git, Docker와 Docker Compose, Bash, OpenSSL이 필요합니다. 클라이언트가 접속할 SSH 계정은 로컬 포트 전달을 사용할 수 있어야 합니다. 이 계정으로 서버에서 아래 명령을 실행하세요.

```sh
git clone https://github.com/zime78/zime-memory.git "$HOME/zime-memory-v4"
cd "$HOME/zime-memory-v4"
./zime-memory up
./zime-memory ps
```

서버에서 API는 `127.0.0.1:17330`으로 열립니다. 첫 실행 시 설치 폴더의 `.zime-memory.env`에 API 인증 키와 저장소 키가 생성됩니다. 아래 절에서 SSH 터널로 이 API에 접속합니다.

## 클라이언트 설치와 서버 연결

작업 컴퓨터에 Git, Node.js 26과 npm, OpenSSH 클라이언트가 필요합니다. Docker는 별도 서버에서 실행합니다.

```sh
git clone https://github.com/zime78/zime-memory.git "$HOME/zime-memory-client"
cd "$HOME/zime-memory-client"
npm ci
npm run build
```

작업 컴퓨터의 터미널 하나에서 SSH 터널을 열고 사용 중에는 그대로 두세요. `user@server.example.com`은 위에서 서버를 설치한 SSH 계정과 주소로 바꿉니다. [OpenSSH 포트 전달 옵션](https://man.openbsd.org/ssh.1#L)

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:27330:127.0.0.1:17330 user@server.example.com
```

작업 컴퓨터의 다른 터미널에서 접속 정보를 설정합니다. SSH 명령은 서버의 API 인증 키만 읽어 변수에 할당합니다. 서버 설치 폴더를 바꿨다면 명령의 경로도 맞추세요.

```sh
ZIME_API_KEY="$(ssh user@server.example.com \
  'sed -n "s/^ZIME_PUBLIC_API_KEY=//p" "$HOME/zime-memory-v4/.zime-memory.env"')"
export ZIME_API_KEY
export ZIME_API_URL=http://127.0.0.1:27330
export ZIME_REMOTE=true
export ZIME_API_TIMEOUT_MS=165000
export ZIME_MEMORY_CLI="$HOME/zime-memory-client/dist/cli/main.js"
"$ZIME_MEMORY_CLI" --json count --store general
```

왼쪽의 `27330`은 클라이언트 포트이고 오른쪽의 `17330`은 서버 포트입니다. 클라이언트 포트를 바꾸면 `ZIME_API_URL`도 같은 값으로 설정하세요. `count` 응답에 `total`이 표시되면 연결이 완료된 것입니다.

## 메모 저장과 검색

두 설치 방식 모두 설정한 `ZIME_MEMORY_CLI`로 아래 명령을 실행합니다.

```sh
"$ZIME_MEMORY_CLI" --json save --compact --wait-sync \
  --content "For CSV exports, use UTF-8 so accented characters display correctly."
"$ZIME_MEMORY_CLI" --json search \
  --query "What encoding should the spreadsheet export use for accented text?"
```

`save` 응답의 `reembedStatus`가 `synced`이면 의미 검색에 쓸 임베딩까지 반영됐습니다. 검색 결과의 ID로 원문을 조회하거나 메모를 삭제할 수 있습니다.

```sh
"$ZIME_MEMORY_CLI" --json get MEMORY_ID
"$ZIME_MEMORY_CLI" --json delete MEMORY_ID
```

### 여러 에이전트에서 같이 쓰기

접속 환경변수를 설정한 터미널에서 에이전트를 시작하세요. 프로젝트 폴더가 달라도 같은 `ZIME_MEMORY_CLI`를 사용하고, 별도 서버에서는 접속 환경변수와 SSH 터널도 공유합니다.

1. Claude Code에 “`ZIME_MEMORY_CLI`로 ‘CSV exports should use UTF-8’을 프로젝트 메모에 저장해 줘”라고 요청합니다.
2. Codex에 “`ZIME_MEMORY_CLI`로 CSV 내보내기에 쓰기로 한 인코딩을 찾아줘”라고 요청합니다. 결과의 ID로 원문도 확인할 수 있습니다.

공통 스킬은 내려받은 저장소의 [.agents/skills/zime-memory/SKILL.md](.agents/skills/zime-memory/SKILL.md)에 있습니다. 현재 작업 폴더에서 스킬을 자동으로 읽지 않으면 에이전트에 설치 폴더의 `SKILL.md` 경로를 알려 주세요.

## 서버 구성

공개판은 Docker 컨테이너 하나에 REST API, 임베딩 워커, Qdrant를 실행합니다. 기본 설정에서는 호스트의 `127.0.0.1:17330`이 컨테이너의 API 포트 `7330`으로 연결됩니다. Qdrant는 컨테이너 내부의 `127.0.0.1:6333`에서 요청을 받습니다.

```mermaid
flowchart TB
    Host["서버 호스트 · 기본 127.0.0.1:17330"]
    subgraph Container["zime-memory Docker 컨테이너"]
        API["REST API · 7330"]
        Queue[("SQLite 작업 큐")]
        Worker["임베딩 워커"]
        Qdrant[("Qdrant · 127.0.0.1:6333")]
        API -->|"메모 저장·검색"| Qdrant
        API -->|"재임베딩 작업 등록"| Queue
        Queue -->|"대기 작업 가져오기"| Worker
        Worker -->|"벡터와 상태 갱신"| Qdrant
    end
    Host --> API
```

[서버 시작 스크립트](scripts/start-public-stack.mjs)가 Qdrant, 워커, API 순서로 준비 상태를 확인하며 띄웁니다. 메모 저장소와 작업 큐, 기본 로컬 임베딩 모델 캐시는 [Docker 볼륨](compose.yaml) `memory_data`를 공유합니다.

## 앱과 서버의 통신 흐름

Claude Code나 Codex 같은 에이전트 앱은 스킬에 따라 CLI를 실행합니다. [CLI의 HTTP 클라이언트](src/cli/remoteClient.ts)는 인자를 JSON으로 보내고 `Authorization: Bearer <API 키>` 헤더를 붙입니다. [API](src/api/server.ts)는 키를 검증한 뒤 [도구 라우트](src/api/routes/tools.ts)에서 요청 인자를 확인합니다.

| 설치 방식 | CLI에서 API까지 |
| --- | --- |
| 로컬 Docker | 호스트의 `./zime-memory`가 `docker compose exec`로 컨테이너 안의 CLI를 실행합니다. CLI는 컨테이너 내부의 `127.0.0.1:7330`으로 요청합니다. |
| 별도 서버 | 위 SSH 예시에서 작업 컴퓨터의 Node.js CLI는 `127.0.0.1:27330`으로 요청합니다. SSH 터널이 서버 호스트의 `127.0.0.1:17330`으로 전달하고 Docker가 API의 `7330`으로 연결합니다. |

아래는 `save --compact --wait-sync`로 저장한 메모의 임베딩이 정상 완료되고, 다음 질문에서 그 메모를 찾는 예시입니다.

```mermaid
sequenceDiagram
    participant Agent as 에이전트 앱
    participant CLI as zime-memory CLI
    participant API as REST API
    participant Queue as 작업 큐
    participant Worker as 워커
    participant DB as Qdrant

    Agent->>CLI: 작업 결정 저장 요청
    CLI->>API: POST /tools/memory_save
    API->>DB: 본문 저장, 임베딩 대기
    API->>Queue: 임베딩 작업 등록
    API->>Queue: 작업 결과 대기
    Worker->>Queue: 대기 작업 가져오기
    Worker->>Worker: 본문 임베딩 생성
    Worker->>DB: 벡터와 완료 상태 저장
    Worker->>Queue: 작업 완료 기록
    Queue-->>API: 작업 완료 조회 결과
    API-->>CLI: 메모 ID와 임베딩 상태
    CLI-->>Agent: 저장 결과
    Agent->>CLI: 다른 표현으로 검색 요청
    CLI->>API: POST /tools/memory_search
    API->>API: 검색 문장을 벡터로 변환
    API->>DB: 유사한 벡터 검색
    DB-->>API: 메모 ID와 일치 결과
    API-->>CLI: 검색 결과
    CLI-->>Agent: 검색 결과
```

`reembedStatus`가 `synced`이면 의미 검색용 벡터가 반영됐습니다. 다른 에이전트도 같은 서버로 연결하면 이 메모를 찾을 수 있습니다.

## 파일 구조

공개판의 설치·통신 경로에서 사용하는 주요 파일입니다.

```text
zime-memory/
├── Dockerfile                              # 단일 컨테이너 이미지 빌드
├── compose.yaml                            # 포트, 볼륨, 환경변수
├── zime-memory                             # 로컬 설치와 Docker CLI 실행
├── package.json                            # Node.js 빌드 및 CLI 진입점
├── .agents/skills/zime-memory/SKILL.md      # 공통 에이전트 스킬
├── .claude/skills/zime-memory               # 공통 스킬을 가리키는 링크
├── scripts/
│   ├── start-public-stack.mjs              # Qdrant·워커·API 시작과 종료
│   ├── start-public-worker.sh              # 모델 준비와 워커 시작
│   └── smoke-public.py                     # 공개 Docker 설치 통합 검사
├── src/
│   ├── cli/
│   │   ├── main.ts                         # 명령행 진입점
│   │   ├── remoteClient.ts                 # HTTP 요청과 응답 처리
│   │   └── daemon.ts                       # 워커와 임베딩 작업 처리
│   ├── api/
│   │   ├── server.ts                       # HTTP 서버 진입점
│   │   ├── middleware/auth.ts              # Bearer 키 검증
│   │   └── routes/tools.ts                 # 도구 요청 검증 및 실행
│   ├── services/
│   │   ├── embeddingService.ts             # 임베딩 모델 선택과 호출
│   │   ├── jobQueue.ts                     # SQLite 작업 큐
│   │   └── qdrantService.ts                # Qdrant 읽기·쓰기
│   └── tools/
│       ├── registry.ts                    # API·CLI 공통 도구 목록
│       ├── memorySave.ts                   # 메모 저장
│       └── memorySearch.ts                 # 의미 검색
└── test/                                   # CLI, API, 큐 회귀 테스트
```

`npm run build`는 클라이언트 실행 파일 `dist/cli/main.js`를 생성합니다. 서버의 설치 폴더에는 최초 실행 때 `.zime-memory.env`가 만들어집니다. 컨테이너에서 볼륨에 저장하는 주요 데이터 경로는 다음과 같습니다.

```text
/app/data/
├── qdrant/              # 텍스트 메모와 벡터
├── queue/               # jobs.sqlite와 워커 상태
├── models/              # 로컬 임베딩 모델 캐시
├── qdrant-snapshots/    # Qdrant 스냅샷
└── secrets.db           # SQLCipher 데이터베이스
```

## 임베딩 모델 선택

Claude, Codex, Gemini 계열 등 대화·코딩 모델은 각 도구에서 선택합니다. 같은 CLI를 쓰는 도구는 같은 API와 메모리를 공유합니다. 검색용 모델은 서버에서 별도로 설정합니다.

기본은 별도 API 키가 필요 없는 로컬 모델입니다. OpenAI 호환 임베딩 서버를 쓰려면 최초 실행 뒤 생성된 `.zime-memory.env`에 `ZIME_PUBLIC_EMBEDDINGS=openai`, 컨테이너에서 도달 가능한 `ZIME_PUBLIC_EMBEDDING_URL`, `ZIME_PUBLIC_EMBEDDING_MODEL`, `ZIME_PUBLIC_EMBEDDING_DIMENSIONS`를 설정하세요. 제공자가 요구하면 `ZIME_PUBLIC_EMBEDDING_API_KEY`도 입력합니다. 모델이나 차원이 달라지면 `ZIME_PUBLIC_COLLECTION`에 별도 컬렉션 이름을 지정하고 `./zime-memory up`을 다시 실행하세요.

## 서버 상태와 데이터

Docker를 실행하는 컴퓨터의 설치 폴더에서 서버 상태를 확인하거나 서비스를 멈춥니다.

```sh
./zime-memory ps
./zime-memory down
```

메모, 워커 큐, 다운로드한 모델은 Docker 볼륨 하나에 보관하며 `down` 뒤에도 남습니다. 서버를 옮길 때 `.zime-memory.env`와 볼륨을 함께 보관하세요.

텍스트 메모의 Qdrant 스냅샷은 `./zime-memory cli backup`으로 만듭니다. 기본 설치에서 이 백업은 수동으로 실행합니다.

서버의 기본 포트가 사용 중이면 `.zime-memory.env`에 `ZIME_PUBLIC_PORT=17331`을 설정하고 `./zime-memory up`을 실행하세요. SSH 터널을 쓰는 클라이언트는 `-L` 오른쪽의 서버 포트도 이 값에 맞춥니다.

## 버전 안내

- **현재 버전 4.1.1**은 CLI가 REST API에 연결하고 워커 프로세스가 임베딩을 처리합니다.
- [기존 2.1.0](https://github.com/zime78/zime-memory/tree/2958726a8ef080592e8387fb126193e95fdd3bdd)은 Claude Code용 MCP 서버입니다. 새 설치는 별도 폴더에서 시작하세요. 기존 메모를 옮기기 전에는 데이터 사본에서 검증하세요.

공개 Docker 구성은 한 사람이 여러 에이전트와 텍스트 메모를 공유하는 용도입니다.

[MIT 라이선스](LICENSE) · [개발 및 테스트](CONTRIBUTING.md)
