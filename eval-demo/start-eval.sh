#!/usr/bin/env bash
# 启动 Agent 评测中心（pi-agent-eval serve）。
#
# 用法:
#   ./start-eval.sh             启动（自动重建过期的 dist、杀掉旧服务、后台运行并健康检查）
#   ./start-eval.sh --foreground  前台运行（Ctrl-C 停止）
#   ./start-eval.sh --stop      停止正在运行的服务
#   ./start-eval.sh --no-build  跳过 dist 过期检查，直接启动
#   ./start-eval.sh --port 8791 指定端口（默认 8791）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
EVAL_DIR="$ROOT/eval-demo"
PACKAGE_DIR="$ROOT/packages/agent-eval"
DASHBOARD_DIR="$PACKAGE_DIR/dashboard"
DATA_FILE="$ROOT/.agent-eval/data.json"
LOG_FILE="/tmp/pi-agent-eval.log"
PORT=8791
FOREGROUND=false
NO_BUILD=false

for arg in "$@"; do
	case "$arg" in
		--foreground) FOREGROUND=true ;;
		--no-build) NO_BUILD=true ;;
		--stop) STOP=true ;;
		--port)
			echo "请使用 --port <number> 指定端口" >&2
			exit 1
			;;
		--port=*)
			PORT="${arg#--port=}"
			;;
		--help | -h)
			cat <<'EOF'
用法: ./start-eval.sh [选项]
  （无参数）   启动：重建过期的 dist、杀掉旧服务、后台运行并健康检查
  --foreground 前台运行（Ctrl-C 停止）
  --stop       停止正在运行的服务
  --no-build   跳过 dist 过期检查，直接启动
  --port <n>   指定端口（默认 8791）
EOF
			exit 0
			;;
		*)
			echo "未知参数: $arg（--help 查看用法）" >&2
			exit 1
			;;
	esac
done

if [[ -n "${STOP:-}" ]]; then
	pids="$(lsof -ti :"$PORT" 2>/dev/null || true)"
	if [[ -z "$pids" ]]; then
		echo "端口 $PORT 上没有运行中的服务。"
		exit 0
	fi
	for pid in $pids; do
		if ps -p "$pid" -o command= | grep -q "agent-eval"; then
			echo "停止评测服务 (pid $pid)"
			kill "$pid"
		fi
	done
	sleep 1
	for pid in $(lsof -ti :"$PORT" 2>/dev/null || true); do
		if ps -p "$pid" -o command= | grep -q "agent-eval"; then
			kill -9 "$pid"
		fi
	done
	echo "已停止。"
	exit 0
fi

# 已有的旧服务先停掉（避免 EADDRINUSE）；命令行路径是 .../agent-eval/...，不能按 pi-agent-eval 匹配
pids="$(lsof -ti :"$PORT" 2>/dev/null || true)"
for pid in $pids; do
	if ps -p "$pid" -o command= | grep -q "agent-eval"; then
		echo "停止旧服务 (pid $pid)"
		kill "$pid"
	fi
done
sleep 1

# dist 过期检查：src 里有比 dist 入口更新的文件则重建
needs_build() {
	local src_dir="$1" dist_marker="$2"
	[[ -f "$dist_marker" ]] || return 0
	[[ -n "$(find "$src_dir" -type f \( -name '*.ts' -o -name '*.tsx' \) -newer "$dist_marker" -print -quit)" ]]
}

if [[ "$NO_BUILD" == "false" ]]; then
	if needs_build "$PACKAGE_DIR/src" "$PACKAGE_DIR/dist/cli.js"; then
		echo "后端 dist 已过期，重新构建…"
		(cd "$PACKAGE_DIR" && npm run build)
	fi
	if needs_build "$DASHBOARD_DIR/src" "$DASHBOARD_DIR/dist/index.html"; then
		echo "前端 dist 已过期，重新构建…"
		(cd "$DASHBOARD_DIR" && npm run build)
	fi
else
	echo "跳过构建检查（--no-build）"
fi

mkdir -p "$(dirname "$DATA_FILE")"

if [[ "$FOREGROUND" == "true" ]]; then
	echo "启动评测服务（前台，Ctrl-C 停止）：http://127.0.0.1:$PORT"
	cd "$EVAL_DIR"
	exec node "$PACKAGE_DIR/dist/cli.js" serve --host 127.0.0.1 --port "$PORT" --data "$DATA_FILE"
fi

echo "启动评测服务（后台，日志：${LOG_FILE}）…"
cd "$EVAL_DIR"
nohup node "$PACKAGE_DIR/dist/cli.js" serve --host 127.0.0.1 --port "$PORT" --data "$DATA_FILE" >"$LOG_FILE" 2>&1 &
started_pid="$!"

# 健康检查（同时确认新进程在监听，避免旧进程残留导致的假成功）
for _ in $(seq 1 20); do
	if curl -sf "http://127.0.0.1:$PORT/api/state" >/dev/null 2>&1; then
		listener="$(lsof -ti :"$PORT" 2>/dev/null | while read -r pid; do ps -p "$pid" -o command= 2>/dev/null | grep -q "agent-eval" && echo "$pid"; done | head -1)"
		if [[ -z "$listener" || "$listener" != "$started_pid" ]]; then
			echo "端口 $PORT 被其他进程占用，新服务未启动成功：" >&2
			tail -10 "$LOG_FILE" >&2
			exit 1
		fi
		echo "评测中心已就绪：http://127.0.0.1:$PORT"
		echo "Agent 目录：$EVAL_DIR/pi-agent.yaml（$(curl -sf "http://127.0.0.1:$PORT/api/agents" | python3 -c "import json,sys; print(', '.join(a['id'] for a in json.load(sys.stdin)))" 2>/dev/null || echo "?")）"
		exit 0
	fi
	sleep 0.5
done

echo "启动失败，最近日志：" >&2
tail -20 "$LOG_FILE" >&2
exit 1
