#!/bin/sh
set -eu

DEMO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ADAPTER=/Users/likang/geminicode/xy/msb-agent-box/adapter-custom-agent
NODE_BIN=/Users/likang/.nvm/versions/node/v22.22.2/bin
MSB="$ADAPTER/node_modules/@superradcompany/microsandbox-darwin-arm64/bin/msb"
PREFIX=pi-agent-provider-sandbox-assistant-

find_box() {
	"$MSB" list --running -q | awk -v prefix="$PREFIX" 'index($0, prefix) == 1 { box=$0 } END { print box }'
}

require_box() {
	BOX=$(find_box)
	if [ -z "$BOX" ]; then
		echo "没有运行中的服务商 sandbox。先执行：npm run sandbox" >&2
		exit 1
	fi
	echo "$BOX"
}

case "${1:-}" in
	start)
		cd "$DEMO_DIR"
		export PATH="$NODE_BIN:$PATH"
		export MSB_KEEP_SANDBOX=1
		exec npm --prefix "$ADAPTER" start -- \
			chat provider-sandbox-assistant \
			--config "$DEMO_DIR/pi-agent-sandbox.yaml" \
			--cwd "$DEMO_DIR"
		;;
	status)
		BOX=$(require_box)
		"$MSB" inspect "$BOX"
		;;
	watch)
		BOX=$(require_box)
		echo "正在观察：$BOX"
		exec "$MSB" logs "$BOX" --follow --timestamps --source all
		;;
	show)
		BOX=$(require_box)
		if ! "$MSB" exec "$BOX" -- test -f /workspace/output/provider-review.md; then
			echo "审核报告还没生成。请回到 Agent 输入：请审核样例服务商申请"
			exit 0
		fi
		echo "=== 审核报告 ==="
		"$MSB" exec "$BOX" -- cat /workspace/output/provider-review.md
		echo
		echo "=== 校验结果 ==="
		"$MSB" exec "$BOX" -- cat /workspace/output/verification.json
		;;
	clean)
		BOX=$(require_box)
		"$MSB" remove --force "$BOX"
		;;
	*)
		echo "Usage: $0 {start|status|watch|show|clean}" >&2
		exit 2
		;;
esac
