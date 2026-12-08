"""현재 Git 인덱스를 새 Docker 프로젝트에서 검증한다."""

import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def main():
    environment = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("COMPOSE_", "ZIME_PUBLIC_"))
    }
    environment["ZIME_PUBLIC_PORT"] = "0"
    tree = subprocess.check_output(["git", "write-tree"], text=True).strip()
    source = subprocess.check_output(["git", "archive", tree])

    with TemporaryDirectory(prefix="zime-memory-smoke-") as temp:
        checkout = Path(temp)
        subprocess.run(["tar", "-xf", "-"], cwd=checkout, input=source, check=True)

        def run(*args, timeout=360):
            result = subprocess.run(
                args,
                cwd=checkout,
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=timeout,
            )
            if result.returncode:
                print(result.stdout[-3500:], flush=True)
                result.check_returncode()
            return result.stdout

        def cli(*args):
            return json.loads(run("./zime-memory", "--json", *args))

        config = checkout / ".zime-memory.env"
        compose = ["docker", "compose", "--env-file", str(config)]
        try:
            print("새 체크아웃에서 이미지 빌드와 모델 다운로드를 확인합니다.", flush=True)
            run("./zime-memory", "up", "--wait-timeout", "240")
            assert config.stat().st_mode & 0o777 == 0o600
            services = run(*compose, "ps", "--all", "--services").splitlines()
            assert services == ["api"], services
            container_id = run(*compose, "ps", "--quiet", "api").strip()
            mounts = json.loads(run("docker", "inspect", "--format", "{{json .Mounts}}", container_id))
            assert len(mounts) == 1 and mounts[0]["Destination"] == "/app/data" and mounts[0]["Type"] == "volume"
            published = json.loads(run("docker", "inspect", "--format", "{{json .NetworkSettings.Ports}}", container_id))
            assert {port for port, bindings in published.items() if bindings} == {"7330/tcp"}, published
            assert run(*compose, "exec", "-T", "api", "id", "-u").strip() != "0"
            assert run(*compose, "exec", "-T", "api", "node", "--version").strip().startswith("v26.")
            run(*compose, "exec", "-T", "api", "test", "-f", "/app/data/.qdrant-initialized")
            print("통과 — 비루트 컨테이너 하나, 데이터 볼륨 하나, 공개 포트 하나를 확인했습니다.", flush=True)
            skill = Path("skills/zime-memory/SKILL.md")
            assert (
                (checkout / ".claude" / skill).read_bytes()
                == (checkout / ".agents" / skill).read_bytes()
            )

            save = cli(
                "save", "--compact", "--wait-sync", "--content",
                "For CSV exports, use UTF-8 so accented characters display correctly.",
                "--tags", "csv,encoding",
            )
            assert save.get("success") and save.get("reembedStatus") == "synced", save
            memo_id = save["id"]
            print("통과 — API에 저장한 메모를 워커가 임베딩했습니다.", flush=True)

            query = "What encoding should the spreadsheet export use for accented text?"
            result = cli("search", "--query", query)
            assert any(
                item["id"] == memo_id and item["matchType"] == "vector"
                for item in result["results"]
            ), result
            print("통과 — 별도 CLI 호출에서 같은 기록을 의미 검색으로 찾았습니다.", flush=True)
            tagged = cli("search", "--query", query, "--tags", "encoding")
            assert any(item["id"] == memo_id for item in tagged["results"]), tagged

            host_port = run(*compose, "port", "api", "7330").strip()
            assert host_port.startswith("127.0.0.1:"), host_port
            try:
                urlopen(f"http://{host_port}/health", timeout=5).close()
            except HTTPError as response:
                assert response.code == 401
            else:
                raise AssertionError("API가 인증 없이 응답했습니다.")
            print("통과 — API가 인증 없는 요청을 거절했습니다.", flush=True)
            api_key = next(
                line.split("=", 1)[1]
                for line in config.read_text().splitlines()
                if line.startswith("ZIME_PUBLIC_API_KEY=")
            )
            request = Request(
                f"http://{host_port}/openapi.json",
                headers={"Authorization": f"Bearer {api_key}"},
            )
            with urlopen(request, timeout=5) as response:
                spec = json.load(response)
            assert spec["openapi"] == "3.0.0"
            assert spec["info"]["version"] == "4.1.1"
            assert {"/health", "/version"} <= spec["paths"].keys()
            run(
                *compose, "exec", "-T", "api",
                "node", "-e",
                "const fs = require('node:fs'); process.exit(fs.existsSync('/app/node_modules/minio') ? 1 : 0);",
            )
            print("통과 — 인증된 OpenAPI 명세와 CLI 태그 인자를 확인했습니다.", flush=True)

            second_daemon = subprocess.run(
                ["./zime-memory", "daemon"],
                cwd=checkout, env=environment, capture_output=True, text=True, timeout=10,
            )
            assert second_daemon.returncode != 0 and "별도 워커" in second_daemon.stderr
            second_worker = subprocess.run(
                [*compose, "exec", "-T", "api", "flock", "-n", "/app/data/queue/worker.lock", "true"],
                cwd=checkout, env=environment, capture_output=True, text=True, timeout=10,
            )
            assert second_worker.returncode == 1
            run(
                *compose, "exec", "-T", "api", "node", "-e",
                "const {pid} = require(process.env.ZIME_JOB_QUEUE_DIR + '/heartbeat.json'); process.kill(pid, 'SIGKILL');",
            )
            assert run("docker", "wait", container_id, timeout=60).strip() == "1"
            print("통과 — 워커가 예기치 않게 종료되면 컨테이너 전체가 실패 상태로 종료됩니다.", flush=True)
            run("./zime-memory", "up", "--wait-timeout", "120")
            restart_save = cli(
                "save", "--compact", "--wait-sync", "--content", "The worker resumed after restart.",
            )
            assert restart_save.get("reembedStatus") == "synced", restart_save
            assert cli("get", memo_id)["id"] == memo_id
            print("통과 — 워커 강제 종료 뒤 재기동하면 메모를 보존하고 새 작업을 처리합니다.", flush=True)

            run(*compose, "kill", "-s", "SIGKILL", "api")
            run("./zime-memory", "up", "--wait-timeout", "120")
            assert cli("get", memo_id)["id"] == memo_id
            assert cli("get", restart_save["id"])["id"] == restart_save["id"]
            print("통과 — 컨테이너 강제 종료 후에도 기록이 유지됩니다.", flush=True)

            container_id = run(*compose, "ps", "--quiet", "api").strip()
            run(
                *compose, "exec", "-T", "api", "node", "-e",
                r"""
                const fs = require('node:fs');
                const api = fs.readdirSync('/proc').find((pid) => {
                  if (!/^\d+$/.test(pid)) return false;
                  try {
                    const argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
                    return argv[0].split('/').at(-1) === 'node' && argv[1] === 'dist/api/server.js';
                  } catch { return false; }
                });
                if (!api) process.exit(1);
                process.kill(Number(api), 'SIGSTOP');
                """,
            )
            run(*compose, "stop", "api", timeout=75)
            assert run("docker", "wait", container_id, timeout=10).strip() == "1"
            print("통과 — 종료에 응답하지 않는 API를 강제로 정리하면 컨테이너가 실패 코드를 반환합니다.", flush=True)

            run("./zime-memory", "up", "--wait-timeout", "120")
            container_id = run(*compose, "ps", "--quiet", "api").strip()
            run(*compose, "stop", "api", timeout=75)
            assert run("docker", "wait", container_id, timeout=10).strip() == "0"
            run("./zime-memory", "down")
            run("./zime-memory", "up", "--wait-timeout", "120")
            assert cli("get", memo_id)["id"] == memo_id
            print("통과 — 중지·재시작 후에도 메모가 조회됩니다.", flush=True)

            assert cli("delete", memo_id).get("success")
            assert not any(item["id"] == memo_id for item in cli("search", "--query", query)["results"])
            print("통과 — 삭제된 메모가 검색 결과에서 빠졌습니다.", flush=True)
        finally:
            if config.is_file():
                run("./zime-memory", "down", "--volumes", "--rmi", "all")


if __name__ == "__main__":
    main()
