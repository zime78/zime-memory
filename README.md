# zime-memory

Claude Code에서 저장한 작업 결정이나 참고 자료를 Codex처럼 다른 도구에서도 다시 찾을 수 있는 개인 메모리입니다. 터미널에서 텍스트를 저장하고, 원래 문장과 다른 표현으로 의미 검색을 할 수 있습니다.

CLI, REST API, 임베딩 워커, Qdrant를 자기 컴퓨터의 Docker 컨테이너 하나에서 실행합니다. 여러 CLI 호출은 같은 API를 사용합니다.

## 시작하기

Docker와 Docker Compose, Bash, OpenSSL이 필요합니다. macOS에서는 Docker Desktop을 실행한 뒤 터미널에서 아래 명령을 입력하세요.

```
git clone https://github.com/zime78/zime-memory.git zime-memory-v4
cd zime-memory-v4
./zime-memory up
```

첫 실행에는 컨테이너 이미지를 빌드하고 로컬 임베딩 모델을 다운로드합니다. 모델 파일은 다음 실행에도 재사용합니다.

```
./zime-memory save --content "For CSV exports, use UTF-8 so accented characters display correctly."
./zime-memory search --query "What encoding should the spreadsheet export use for accented text?"
```

검색 응답의 항목 ID를 사용해 해당 메모를 확인하거나 삭제할 수 있습니다.

```
./zime-memory get MEMORY_ID
./zime-memory delete MEMORY_ID
./zime-memory cli --help
```

### 여러 에이전트에서 같이 쓰기

두 도구에 이 저장소를 작업 폴더로 열고 아래 예시를 차례로 요청합니다.

1. Claude Code에서 “`./zime-memory save`로 ‘CSV exports should use UTF-8’을 프로젝트 메모에 저장해 줘.”
2. Codex에서 “`./zime-memory search`로 CSV 내보내기에 어떤 인코딩을 쓰기로 했는지 찾아줘.”

`./zime-memory`는 CLI를 인증된 로컬 API에 연결합니다. 두 도구에서 같은 설치 폴더를 가리키면 같은 기록을 사용합니다.

공통 스킬은 [.agents/skills/zime-memory/SKILL.md](.agents/skills/zime-memory/SKILL.md)에 있습니다. 스킬을 자동으로 읽지 않는 도구에는 이 파일을 읽고 작업 폴더에서 같은 CLI를 호출하도록 요청하세요.

이미 설치한 서버를 다른 프로젝트에서도 쓰려면 그 프로젝트에서 에이전트를 시작하기 전에 `ZIME_MEMORY_CLI`를 설치 폴더의 실행 파일 절대 경로로 지정하세요. 에이전트에는 위 스킬 파일을 읽도록 요청합니다.

## 임베딩 모델 선택

Claude, Codex, Gemini 계열 등 대화·코딩 모델은 각 도구에서 선택합니다. 같은 CLI를 쓰는 도구는 같은 API와 메모리를 공유합니다. 검색용 모델은 서버에서 별도로 설정합니다.

기본은 별도 API 키가 필요 없는 로컬 모델입니다. OpenAI 호환 임베딩 서버를 쓰려면 최초 실행 뒤 생성된 `.zime-memory.env`에 `ZIME_PUBLIC_EMBEDDINGS=openai`, 컨테이너에서 도달 가능한 `ZIME_PUBLIC_EMBEDDING_URL`, `ZIME_PUBLIC_EMBEDDING_MODEL`, `ZIME_PUBLIC_EMBEDDING_DIMENSIONS`를 설정하세요. 제공자가 요구하면 `ZIME_PUBLIC_EMBEDDING_API_KEY`도 입력합니다. 모델이나 차원이 달라지면 `ZIME_PUBLIC_COLLECTION`에 별도 컬렉션 이름을 지정하고 `./zime-memory up`을 다시 실행하세요.

## 서비스 상태와 데이터

```
./zime-memory ps
./zime-memory down
```

API는 기본적으로 이 컴퓨터의 `127.0.0.1:17330`에 열립니다. API 인증 키와 저장소 키는 설치할 때 `.zime-memory.env`에 생성됩니다. 메모, 워커 큐, 다운로드한 모델은 Docker 볼륨 하나에 보관하며 `down` 뒤에도 남습니다. 서버를 옮길 때 설정 파일과 볼륨을 함께 보관하세요.

텍스트 메모의 Qdrant 스냅샷은 `./zime-memory cli backup`으로 만듭니다. 기본 설치에서 이 백업은 수동으로 실행합니다.

기본 포트가 사용 중이면 `ZIME_PUBLIC_PORT=17331 ./zime-memory up`처럼 다른 포트를 지정할 수 있습니다.

## 버전 안내

- **현재 버전 4.1.1**은 CLI가 REST API에 연결하고 워커 프로세스가 임베딩을 처리합니다.
- [기존 2.1.0](https://github.com/zime78/zime-memory/tree/2958726a8ef080592e8387fb126193e95fdd3bdd)은 Claude Code용 MCP 서버입니다. 새 설치는 위 명령으로 별도 폴더에서 시작하세요. 기존 메모를 옮기기 전에는 데이터 사본에서 검증하세요.

공개 Docker 구성은 한 사람이 자기 컴퓨터에서 여러 에이전트와 텍스트 메모를 공유하는 데 사용합니다.

[MIT 라이선스](LICENSE) · [개발 및 테스트](CONTRIBUTING.md)
