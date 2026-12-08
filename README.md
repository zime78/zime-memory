# zime-memory

Claude Code에서 저장한 작업 결정이나 참고 자료를 Codex처럼 다른 도구에서도 다시 찾을 수 있는 개인 메모리입니다. 터미널에서 텍스트를 저장하고, 원래 문장과 다른 표현으로 의미 검색을 할 수 있습니다.

REST API, 임베딩 워커, Qdrant는 Docker 컨테이너 하나에서 실행됩니다. CLI는 같은 컴퓨터에서 실행하거나 별도 서버의 API에 연결할 수 있습니다.

## 시작하기

| 설치 방식 | 서버가 실행되는 곳 | 작업 컴퓨터에서 할 일 |
| --- | --- | --- |
| [로컬 Docker 설치](#로컬-docker-설치) | 내 작업 컴퓨터 | Docker를 시작하고 내장 CLI 사용 |
| [별도 서버와 클라이언트](#별도-서버-설치) | SSH로 접속할 수 있는 서버 | [Node.js CLI 설치 후 SSH로 연결](#클라이언트-설치와-서버-연결) |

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
