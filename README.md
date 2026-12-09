# zime-memory

**AI 도구를 바꿔도 작업 기록은 이어집니다.**

zime-memory는 여러 AI 모델과 도구에서 작업 기록을 이어 쓰는 오픈소스 개인 메모리입니다. 내 컴퓨터나 개인 서버에 Docker로 설치하고 일반 메모, 이미지, 파일, 암호를 용도에 맞게 저장할 수 있습니다.

[공개 릴리스 v4.3.0](https://github.com/zime78/zime-memory/releases/tag/v4.3.0) · [로컬 Docker 설치](#로컬-docker-설치) · [별도 서버에 설치](#별도-서버-설치)

## 시작하기

### zime-memory는 언제 유용한가요?

| 비교할 방식 | zime-memory로 할 수 있는 일 |
| --- | --- |
| 도구 내장 메모리 | **도구를 바꿔도 같은 기록으로 작업을 잇습니다.** 한 AI에서 남긴 빌드 명령이나 오류 해결법을 다른 AI가 같은 저장소에서 찾아 씁니다. |
| 프로젝트 Markdown | **기억나는 말로 결정의 이유를 찾습니다.** “CSV가 깨지지 않으려면 뭘 써야 해?”처럼 저장할 때와 다른 표현으로 물어도 관련 메모를 찾을 수 있습니다. |
| 클라우드 메모리 | **메모와 업무 자료를 내 환경에서 관리합니다.** 기본 설정에서는 검색도 로컬에서 처리합니다. 이미지와 파일은 원본으로 보관하고 암호와 토큰은 별도로 암호화합니다. |

공개판에서는 연결한 AI 도구에 일반 메모의 저장과 검색을 요청합니다. 첨부 자료는 원본을 보관하고 등록한 설명으로 검색합니다.

### 로컬 Docker 설치

내 컴퓨터 한 대에서 먼저 써볼 때 이 방법으로 시작하세요. Git, Bash, OpenSSL, Docker와 Docker Compose가 필요합니다. macOS에서는 [Docker Desktop](https://docs.docker.com/desktop/)을 설치하고 실행하세요.

터미널에서 아래 명령을 실행합니다.

```sh
git clone https://github.com/zime78/zime-memory.git "$HOME/zime-memory-v4"
cd "$HOME/zime-memory-v4"
./zime-memory up
```

첫 실행에는 컨테이너 이미지를 빌드하고 검색용 모델을 내려받습니다. 설치가 끝나면 같은 터미널에서 연결을 확인하세요.

```sh
./zime-memory --json count --store general
```

응답에 `total`이 표시되면 준비된 상태입니다. 처음 설치했다면 `0`이면 정상입니다. 이제 [첫 메모 저장과 검색](#메모-저장과-검색)을 따라 해보세요.

## 메모 저장과 검색

### 여러 에이전트에서 같이 쓰기

`./zime-memory up`이 `dist/skills/zime-memory/`에 `SKILL.md`와 CLI 실행기 `scripts/zime-memory`를 함께 생성합니다. 설치 폴더에서 아래 명령을 실행해 평소 작업하는 프로젝트에 스킬을 연결하세요.

```sh
./zime-memory skill install "$HOME/my-project/.agents/skills/zime-memory"
```

`my-project`를 실제 프로젝트 경로로 바꾸세요. Codex는 `.agents/skills`, Claude Code는 `.claude/skills`를 사용합니다. 다른 도구에서는 해당 도구의 스킬 경로에 설치하거나 생성된 `SKILL.md` 경로를 알려 주세요. 같은 저장소를 쓸 도구에는 같은 zime-memory 설치에서 스킬을 설치하세요. 별도 서버에 접속할 때는 [클라이언트 연결 설정](#클라이언트-설치와-서버-연결)을 먼저 완료하세요.

스킬 속 실행기는 작업 위치에 상관없이 연결한 Docker 또는 원격 CLI를 호출합니다. 로컬 Docker 사용 시 Bash와 Docker Compose가 필요합니다. 설치 연결에는 로컬 폴더 경로만 기록하며, 서버의 인증 키와 DB 키는 설치 폴더에 둡니다. 업데이트한 실행기를 작업 프로젝트에도 반영하려면 같은 스킬 설치 명령을 다시 실행하세요.

**1. 평소 쓰는 AI 도구에 프로젝트 결정 저장을 부탁합니다.**

> zime-memory 스킬로 “For CSV exports, use UTF-8 so accented characters display correctly.”를 프로젝트 메모로 저장해 줘. 바로 다른 도구에서 찾을 수 있는지도 확인해 줘.

**2. 다른 AI 도구에서 같은 결정을 다른 문장으로 찾아봅니다.**

> zime-memory 스킬로 “What encoding should the spreadsheet export use for accented text?”를 검색해 줘.

검색 결과에 UTF-8을 쓰기로 한 메모가 나오면 성공입니다. 같은 방식으로 다음 세션에서 다시 쓸 빌드 명령, 해결한 오류와 그 원인, 참고 링크도 남길 수 있습니다.

<details>
<summary>AI 도구 없이 터미널에서 저장하고 검색하기</summary>

로컬 Docker 설치 폴더에서 실행하세요.

```sh
./zime-memory --json save --compact --wait-sync \
  --content "For CSV exports, use UTF-8 so accented characters display correctly."
./zime-memory --json search \
  --query "What encoding should the spreadsheet export use for accented text?"
```

저장 결과의 `reembedStatus`가 `synced`이면 의미 검색에도 반영된 상태입니다. 검색 결과에서 얻은 ID로 원문을 조회하거나 필요한 메모를 삭제할 수 있습니다. 아래 명령의 `MEMORY_ID`를 실제 ID로 바꾸세요.

```sh
./zime-memory --json get MEMORY_ID
```

삭제가 필요하면 같은 ID로 `./zime-memory --json delete MEMORY_ID`를 실행합니다.

</details>

## 이미지·파일·암호 저장

첨부 파일은 이미지(`images`)와 파일(`files`)로 나뉩니다. 원본은 데이터 볼륨에 저장하고, 입력한 설명으로 검색합니다. 이미지 속 글자나 문서 내용으로도 찾으려면 검색할 내용을 설명에 함께 적으세요. 아래는 로컬 Docker 설치 폴더의 `example.txt`를 저장하는 예시입니다.

```sh
{
  printf '{"fileData":"'
  openssl base64 -A -in ./example.txt
  printf '"}\n'
} | ./zime-memory --json save --input - --store files \
  --original-name example.txt --mime-type text/plain \
  --description "프로젝트 설정과 빌드 명령을 정리한 메모"
```

이미지는 `--store images`와 원본에 맞는 MIME 타입을 지정합니다. 검색할 때도 해당 저장소를 지정하세요. 검색 결과의 ID로 `download`를 실행하면 결과의 `data`에 base64 원본이 들어 있습니다. 기본 원격 CLI 다운로드는 원본 크기가 20 MiB를 넘으면 중단합니다.

```sh
./zime-memory --json search --store files --query "빌드 명령"
./zime-memory --json download MEMORY_ID --store files
```

암호와 토큰은 `secrets` 저장소에 별도로 저장합니다. 저장에 필요한 `name`, `value`, `secretType`은 `--input -`로 JSON을 전달할 수 있습니다. `get --store secrets`는 비밀값을 반환하므로 터미널 출력과 로그를 공유할 때 주의하세요. 공통 에이전트 스킬은 일반 메모를 사용하는 용도입니다.

## 막혔을 때

| 상황 | 확인할 것 |
| --- | --- |
| 첫 실행이 오래 걸려요 | 이미지를 빌드하고 모델을 받는 중일 수 있습니다. 설치가 끝난 뒤 `./zime-memory ps`로 상태를 확인하세요. |
| Docker에 연결할 수 없어요 | Docker Desktop 또는 서버의 Docker 엔진이 실행 중인지, `docker compose version`이 동작하는지 확인하세요. |
| AI 도구가 스킬을 못 찾아요 | 프로젝트에서 사용하는 도구의 스킬 폴더에 설치했는지 확인하세요. 자동으로 읽지 않으면 설치된 `SKILL.md`의 경로를 알려 주세요. |
| 별도 서버에 접속할 수 없어요 | SSH 터널을 연 터미널이 살아 있는지 확인하세요. 다른 터미널의 `ZIME_API_URL`에는 터널의 클라이언트 포트를 지정합니다. |
| 서버 포트가 이미 사용 중이에요 | 설치 폴더의 `.zime-memory.env`에 `ZIME_PUBLIC_PORT=17331`을 설정하고 `./zime-memory up`을 실행하세요. SSH 터널을 쓴다면 `-L` 오른쪽의 서버 포트도 바꿉니다. |
| 방금 저장한 메모가 검색에 안 나와요 | 저장 응답의 `reembedStatus`가 `synced`인지 확인하세요. 두 AI 도구가 같은 설치나 서버를 사용 중인지도 확인하세요. |

설치를 멈추려면 설치 폴더에서 `./zime-memory down`을 실행하세요. Docker 볼륨에 보관된 메모는 다시 시작하면 이어서 사용할 수 있습니다.

## 별도 서버 설치

여러 작업 컴퓨터에서 개인 메모를 이어 쓰려면 SSH로 접속할 수 있는 서버에서 Docker를 실행하세요. 서버를 설치한 후 [클라이언트 연결](#클라이언트-설치와-서버-연결)까지 설정합니다.

<details>
<summary>서버에서 실행할 명령</summary>

서버에 Git, Docker와 Docker Compose, Bash, OpenSSL이 필요합니다. 클라이언트가 접속할 SSH 계정은 로컬 포트 전달을 사용할 수 있어야 합니다. 이 계정으로 서버에서 아래 명령을 실행하세요.

```sh
git clone https://github.com/zime78/zime-memory.git "$HOME/zime-memory-v4"
cd "$HOME/zime-memory-v4"
./zime-memory up
./zime-memory ps
```

서버에서 API는 `127.0.0.1:17330`으로 열립니다. 첫 실행 시 설치 폴더의 `.zime-memory.env`에 API 인증 키와 저장소 키가 생성됩니다. 아래 절에서 SSH 터널로 이 API에 접속합니다.

</details>

## 클라이언트 설치와 서버 연결

<details>
<summary>Node.js CLI 설치와 SSH 터널 설정</summary>

작업 컴퓨터에 Git, Node.js 26과 npm, Bash, OpenSSH 클라이언트가 필요합니다. Docker는 별도 서버에서 실행합니다.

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
cd "$HOME/zime-memory-client"
./dist/cli/main.js --json count --store general
```

왼쪽의 `27330`은 클라이언트 포트이고 오른쪽의 `17330`은 서버 포트입니다. 클라이언트 포트를 바꾸면 `ZIME_API_URL`도 같은 값으로 설정하세요. `count` 응답에 `total`이 표시되면 연결이 완료된 것입니다.

에이전트에서도 원격 서버를 사용하려면 클라이언트 폴더에서 스킬을 설치하고, 접속 정보를 설정한 터미널에서 에이전트를 시작하세요.

```sh
./zime-memory skill install "$HOME/my-project/.agents/skills/zime-memory"
```

</details>

## 서버 구성

공개판은 한 번 설치하면 Docker 컨테이너 1개와 데이터 볼륨 1개에서 다음 저장소를 함께 사용합니다.

| 유형 | 저장 위치 |
| --- | --- |
| 일반 메모 (`general`) | Qdrant에 본문과 검색 벡터를 저장합니다. |
| 이미지 (`images`) | 원본은 볼륨의 이미지 디렉터리, 설명과 검색 벡터는 Qdrant에 저장합니다. |
| 파일 (`files`) | 원본은 볼륨의 파일 디렉터리, 설명과 검색 벡터는 Qdrant에 저장합니다. |
| 암호 (`secrets`) | SQLCipher 암호화 DB에 별도로 저장합니다. |

<details>
<summary>Docker 구성도와 볼륨 보기</summary>

공개판은 Docker 컨테이너 하나에 REST API, 임베딩 워커, Qdrant를 실행합니다. 기본 설정에서는 호스트의 `127.0.0.1:17330`이 컨테이너의 API 포트 `7330`으로 연결됩니다. Qdrant는 컨테이너 내부의 `127.0.0.1:6333`에서 요청을 받습니다.

```mermaid
flowchart TB
    Host["서버 호스트 · 기본 127.0.0.1:17330"]
    subgraph Container["zime-memory Docker 컨테이너"]
        API["REST API · 7330"]
        Queue[("SQLite 작업 큐")]
        Worker["임베딩 워커"]
        Qdrant[("Qdrant · 127.0.0.1:6333")]
        Objects[("이미지·파일 원본")]
        Secrets[("SQLCipher · 암호")]
        API -->|"메모·첨부 설명 저장과 검색"| Qdrant
        API -->|"원본 저장과 다운로드"| Objects
        API -->|"암호 저장과 조회"| Secrets
        API -->|"재임베딩 작업 등록"| Queue
        Queue -->|"대기 작업 가져오기"| Worker
        Worker -->|"벡터와 상태 갱신"| Qdrant
    end
    Host --> API
```

[서버 시작 스크립트](scripts/start-public-stack.mjs)가 Qdrant, 워커, API 순서로 준비 상태를 확인하며 띄웁니다. 메모, 첨부 원본, 암호 DB, 작업 큐, 기본 로컬 임베딩 모델 캐시는 [Docker 볼륨](compose.yaml) `memory_data`를 공유합니다.

</details>

## 앱과 서버의 통신 흐름

<details>
<summary>REST API와 저장·검색 순서 보기</summary>

에이전트는 스킬 폴더의 `scripts/zime-memory`를 호출합니다. 실행기는 설치할 때 연결한 로컬 Docker 또는 Node.js CLI로 명령을 전달합니다. [CLI의 HTTP 클라이언트](src/cli/remoteClient.ts)는 인자를 JSON으로 보내고 `Authorization: Bearer <API 키>` 헤더를 붙입니다. [API](src/api/server.ts)는 키를 검증한 뒤 [도구 라우트](src/api/routes/tools.ts)에서 요청 인자를 확인합니다.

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

</details>

## 파일 구조

<details>
<summary>공개 코드와 실행 데이터 경로 보기</summary>

공개판의 설치·통신 경로에서 사용하는 주요 파일입니다.

```text
zime-memory/
├── Dockerfile                              # 단일 컨테이너 이미지 빌드
├── compose.yaml                            # 포트, 볼륨, 환경변수
├── zime-memory                             # 로컬 설치와 Docker CLI 실행
├── package.json                            # Node.js 빌드 및 CLI 진입점
├── .agents/skills/zime-memory/
│   ├── SKILL.md                            # 에이전트 사용 지침
│   └── scripts/zime-memory                 # 연결된 설치의 CLI 실행
├── .claude/skills/zime-memory               # 공통 스킬을 가리키는 링크
├── scripts/
│   ├── build-skill.sh                      # 스킬 생성과 프로젝트 설치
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

`npm run build`는 클라이언트 실행 파일 `dist/cli/main.js`를 생성합니다. Docker 이미지 빌드와 로컬 시작에도 같은 생성 스크립트를 사용해 `dist/skills/zime-memory/`에 스킬과 실행기를 구성합니다. 서버의 설치 폴더에는 최초 실행 때 `.zime-memory.env`가 만들어집니다. 컨테이너에서 볼륨에 저장하는 주요 데이터 경로는 다음과 같습니다.

```text
/app/data/
├── qdrant/              # 텍스트 메모와 벡터
├── objects/             # 원본 이미지와 원본 파일을 별도 디렉터리에 저장
├── queue/               # jobs.sqlite와 워커 상태
├── models/              # 로컬 임베딩 모델 캐시
├── qdrant-snapshots/    # Qdrant 스냅샷
└── secrets.db           # SQLCipher 데이터베이스
```

</details>

## 임베딩 모델 선택

<details>
<summary>로컬 모델과 OpenAI 호환 모델 설정 보기</summary>

Claude, Codex, Gemini 계열 등 대화·코딩 모델은 각 도구에서 선택합니다. 같은 CLI를 쓰는 도구는 같은 API와 메모리를 공유합니다. 검색용 모델은 서버에서 별도로 설정합니다.

기본은 별도 API 키가 필요 없는 로컬 모델입니다. OpenAI 호환 임베딩 서버를 쓰려면 최초 실행 뒤 생성된 `.zime-memory.env`에 `ZIME_PUBLIC_EMBEDDINGS=openai`, 컨테이너에서 도달 가능한 `ZIME_PUBLIC_EMBEDDING_URL`, `ZIME_PUBLIC_EMBEDDING_MODEL`, `ZIME_PUBLIC_EMBEDDING_DIMENSIONS`를 설정하세요. 제공자가 요구하면 `ZIME_PUBLIC_EMBEDDING_API_KEY`도 입력합니다. 모델이나 차원이 달라지면 `ZIME_PUBLIC_COLLECTION`에 별도 컬렉션 이름을 지정하고 `./zime-memory up`을 다시 실행하세요.

</details>

## 서버 상태와 데이터

<details>
<summary>상태 확인, 중지, 백업 명령 보기</summary>

Docker를 실행하는 컴퓨터의 설치 폴더에서 서버 상태를 확인하거나 서비스를 멈춥니다.

```sh
./zime-memory ps
./zime-memory down
```

메모, 이미지·파일 원본, 암호 DB, 워커 큐와 모델은 Docker 볼륨에 보관하며 `down` 뒤에도 남습니다. 전체 데이터를 옮기거나 백업할 때는 먼저 서비스를 멈추고 `.zime-memory.env`와 볼륨을 함께 보관하세요.

텍스트 메모의 Qdrant 스냅샷은 `./zime-memory cli backup`으로 만듭니다. 기본 설치에서 이 백업은 수동으로 실행합니다.

</details>

## 버전 안내

- **현재 버전 4.3.0**은 빌드와 로컬 시작 시 CLI 실행기를 포함한 에이전트 스킬을 생성합니다. 업데이트할 때는 설치 폴더에서 소스를 갱신한 뒤 `./zime-memory up`을 실행하세요. 기존 `.zime-memory.env`와 데이터 볼륨을 유지합니다.

[변경 이력](CHANGELOG.md)

[MIT 라이선스](LICENSE) · [개발 및 테스트](CONTRIBUTING.md)
