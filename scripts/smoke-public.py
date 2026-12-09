"""현재 Git 인덱스를 새 Docker 프로젝트에서 검증한다."""

import base64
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

        def run(*args, timeout=360, input_text=None):
            """격리된 체크아웃에서 명령을 실행하고 표준 출력을 반환한다."""
            result = subprocess.run(
                args,
                cwd=checkout,
                env=environment,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                input=input_text,
                text=True,
                timeout=timeout,
            )
            if result.returncode:
                print(result.stdout[-3500:], flush=True)
                result.check_returncode()
            return result.stdout

        def cli(*args):
            """공개 CLI를 JSON 출력 모드로 호출한다."""
            return json.loads(run("./zime-memory", "--json", *args))

        def cli_input(command, payload):
            """표준 입력의 JSON을 `--input -`로 공개 CLI에 전달한다."""
            return json.loads(
                run(
                    "./zime-memory",
                    "--json",
                    command,
                    "--input",
                    "-",
                    input_text=json.dumps(payload),
                )
            )

        def assert_download_round_trip(item_id, store, expected_bytes):
            """인라인 base64 다운로드가 저장한 바이트와 정확히 같은지 확인한다."""
            expected_base64 = base64.b64encode(expected_bytes).decode("ascii")
            downloaded = cli("download", item_id, "--store", store)
            assert downloaded.get("success") is True, downloaded
            assert downloaded.get("store") == store, downloaded
            assert downloaded.get("encoding") == "base64", downloaded
            assert downloaded.get("fileSize") == len(expected_bytes), downloaded
            assert downloaded.get("data") == expected_base64, downloaded
            assert base64.b64decode(downloaded["data"], validate=True) == expected_bytes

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
            generated_skill = checkout / "dist" / "skills" / "zime-memory"
            assert (generated_skill / "SKILL.md").is_file()
            assert os.access(generated_skill / "scripts" / "zime-memory", os.X_OK)
            run(
                *compose,
                "exec",
                "-T",
                "api",
                "test",
                "-x",
                "/app/dist/skills/zime-memory/scripts/zime-memory",
            )
            run(
                *compose,
                "exec",
                "-T",
                "api",
                "test",
                "-f",
                "/app/dist/skills/zime-memory/SKILL.md",
            )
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

            from_image_skill = json.loads(
                run(
                    *compose,
                    "exec",
                    "-T",
                    "-e",
                    "ZIME_API_URL=http://127.0.0.1:7330",
                    "api",
                    "/app/dist/skills/zime-memory/scripts/zime-memory",
                    "--json",
                    "get",
                    memo_id,
                )
            )
            assert from_image_skill["id"] == memo_id

            with TemporaryDirectory(prefix="zime-memory skill smoke ") as skill_temp:
                skill_root = Path(skill_temp)
                target = skill_root / "Installed Skill With Spaces"
                run("./zime-memory", "skill", "install", str(target))
                assert (target / "SKILL.md").is_file()
                launcher = target / "scripts" / "zime-memory"
                assert os.access(launcher, os.X_OK)
                assert not any(target.rglob(".zime-memory.env"))

                installed_files = {
                    relative: (target / relative).read_bytes()
                    for relative in (Path("SKILL.md"), Path("scripts/zime-memory"))
                }
                run("./zime-memory", "skill", "install", str(target))
                assert all(
                    (target / relative).read_bytes() == contents
                    for relative, contents in installed_files.items()
                )

                unrelated = skill_root / "Unrelated Existing Skill"
                unrelated.mkdir()
                unrelated_marker = b"---\nname: unrelated\n---\n"
                (unrelated / "SKILL.md").write_bytes(unrelated_marker)
                refused = subprocess.run(
                    ["./zime-memory", "skill", "install", str(unrelated)],
                    cwd=checkout,
                    env=environment,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                assert refused.returncode != 0, refused.stdout
                assert (unrelated / "SKILL.md").read_bytes() == unrelated_marker
                assert not (unrelated / "scripts" / "zime-memory").exists()

                launcher_environment = environment.copy()
                launcher_environment.pop("ZIME_MEMORY_CLI", None)
                working_directory = skill_root / "Different Working Directory"
                working_directory.mkdir()
                launched = subprocess.run(
                    [str(launcher), "--json", "get", memo_id],
                    cwd=working_directory,
                    env=launcher_environment,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                assert launched.returncode == 0, launched.stderr
                assert json.loads(launched.stdout)["id"] == memo_id
            print(
                "통과 — 스킬 번들을 외부 경로에 반복 설치하고 복사된 실행기로 같은 서버 기록을 조회했습니다.",
                flush=True,
            )

            general_total = cli("count", "--store", "general")["total"]
            image_bytes = base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
            )
            file_bytes = b"zime-memory public file round-trip\n"
            image_description = "Public smoke image with a violet pixel marker for exact retrieval."
            file_description = "Public smoke file containing an amber archive receipt for exact retrieval."
            image_save = cli_input(
                "save",
                {
                    "store": "images",
                    "fileData": base64.b64encode(image_bytes).decode("ascii"),
                    "mimeType": "image/png",
                    "originalName": "public-smoke.png",
                    "description": image_description,
                    "resolution": {"width": 1, "height": 1},
                    "tags": ["public-smoke", "image"],
                    "compact": True,
                },
            )
            file_save = cli_input(
                "save",
                {
                    "store": "files",
                    "fileData": base64.b64encode(file_bytes).decode("ascii"),
                    "mimeType": "text/plain",
                    "originalName": "public-smoke.txt",
                    "description": file_description,
                    "tags": ["public-smoke", "file"],
                    "compact": True,
                },
            )
            secret_value = "public-smoke-password-not-for-use"
            secret_name = "public-smoke-password"
            secret_save = cli_input(
                "save",
                {
                    "store": "secrets",
                    "name": secret_name,
                    "value": secret_value,
                    "secretType": "password",
                    "service": "public-smoke",
                    "tags": ["public-smoke"],
                    "notes": "Integration-only dummy secret.",
                    "compact": True,
                },
            )
            for saved, store in (
                (image_save, "images"),
                (file_save, "files"),
                (secret_save, "secrets"),
            ):
                assert saved.get("success") is True and saved.get("store") == store, saved
            image_id = image_save["id"]
            file_id = file_save["id"]
            secret_id = secret_save["id"]

            assert_download_round_trip(image_id, "images", image_bytes)
            assert_download_round_trip(file_id, "files", file_bytes)
            image_search = cli_input(
                "search",
                {"store": "images", "query": image_description, "scoreThreshold": 0},
            )
            file_search = cli_input(
                "search",
                {"store": "files", "query": file_description, "scoreThreshold": 0},
            )
            assert any(
                item["id"] == image_id and item["store"] == "images"
                for item in image_search["results"]
            ), image_search
            assert any(
                item["id"] == file_id and item["store"] == "files"
                for item in file_search["results"]
            ), file_search
            assert cli("count", "--store", "general")["total"] == general_total
            stats = cli("stats")
            assert stats["general"]["pointsCount"] == general_total, stats
            assert stats["images"]["objectCount"] == stats["files"]["objectCount"] == 1, stats
            assert stats["secrets"]["total"] == 1 and stats["totalPoints"] == general_total + 3, stats

            limited_download = subprocess.run(
                [
                    *compose, "exec", "-T",
                    "-e", "ZIME_REMOTE=true",
                    "-e", "ZIME_API_URL=http://127.0.0.1:7330",
                    "-e", "ZIME_DOWNLOAD_MAX_BYTES=1",
                    "api", "node", "dist/cli/main.js", "--json", "download",
                    image_id, "--store", "images",
                ],
                cwd=checkout, env=environment, capture_output=True, text=True, timeout=30,
            )
            assert limited_download.returncode == 2 and "상한" in limited_download.stderr
            assert "--url-only" not in limited_download.stderr and not limited_download.stdout

            secret_list = cli("list", "--store", "secrets")
            listed_secret = next(item for item in secret_list["secrets"] if item["id"] == secret_id)
            assert listed_secret["secretType"] == "password", listed_secret
            assert "value" not in listed_secret and secret_value not in json.dumps(secret_list)
            secret_search = cli_input("search", {"store": "secrets", "query": secret_name})
            searched_secret = next(item for item in secret_search["results"] if item["id"] == secret_id)
            assert "value" not in searched_secret and secret_value not in json.dumps(secret_search)
            secret_read = cli_input("get", {"store": "secrets", "id": secret_id})
            assert secret_read.get("store") == "secrets", secret_read
            assert secret_read.get("value") == secret_value, "ID 지정 비밀값 조회가 원본 값을 반환하지 않았습니다."
            run(
                *compose,
                "exec",
                "-T",
                "-e",
                f"SMOKE_SECRET={secret_value}",
                "api",
                "node",
                "-e",
                "const fs=require('node:fs'); const names=fs.readdirSync('/app/data').filter((name)=>name.startsWith('secrets.db')); "
                "if(names.length===0) process.exit(2); const secret=Buffer.from(process.env.SMOKE_SECRET); "
                "process.exit(names.some((name)=>fs.readFileSync('/app/data/'+name).includes(secret)) ? 1 : 0);",
            )
            print(
                "통과 — 한 설치에서 일반·이미지·파일·암호 저장소를 분리하고 바이너리 왕복·비밀값 노출 범위를 확인했습니다.",
                flush=True,
            )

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
            assert spec["info"]["version"] == json.loads((checkout / "package.json").read_text())["version"]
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
            assert_download_round_trip(image_id, "images", image_bytes)
            assert_download_round_trip(file_id, "files", file_bytes)
            assert cli_input("get", {"store": "secrets", "id": secret_id})["value"] == secret_value
            print("통과 — 워커 강제 종료 뒤 재기동하면 네 저장소의 기록을 보존하고 새 작업을 처리합니다.", flush=True)

            run(*compose, "kill", "-s", "SIGKILL", "api")
            run("./zime-memory", "up", "--wait-timeout", "120")
            assert cli("get", memo_id)["id"] == memo_id
            assert cli("get", restart_save["id"])["id"] == restart_save["id"]
            assert_download_round_trip(image_id, "images", image_bytes)
            assert_download_round_trip(file_id, "files", file_bytes)
            assert cli_input("get", {"store": "secrets", "id": secret_id})["value"] == secret_value
            print("통과 — 컨테이너 강제 종료 후에도 파일·이미지·암호화 비밀값이 유지됩니다.", flush=True)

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
            assert_download_round_trip(image_id, "images", image_bytes)
            assert_download_round_trip(file_id, "files", file_bytes)
            assert cli_input("get", {"store": "secrets", "id": secret_id})["value"] == secret_value
            assert cli("count", "--store", "general")["total"] == general_total + 1
            print("통과 — down/up 뒤에도 네 저장소의 데이터와 저장소별 건수가 유지됩니다.", flush=True)

            assert cli("delete", memo_id).get("success")
            assert not any(item["id"] == memo_id for item in cli("search", "--query", query)["results"])
            print("통과 — 삭제된 메모가 검색 결과에서 빠졌습니다.", flush=True)
        finally:
            if config.is_file():
                run("./zime-memory", "down", "--volumes", "--rmi", "all")


if __name__ == "__main__":
    main()
