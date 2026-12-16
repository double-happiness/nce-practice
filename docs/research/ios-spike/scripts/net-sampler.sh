#!/bin/bash
# 采样模拟器里 NCESpike 及其 WebKit 扩展进程（WebContent/Networking/GPU）和 sirittsd 的网络 socket
# 用法：net-sampler.sh <秒数> <输出文件>
duration=${1:-40}; out=${2:-/dev/stdout}
end=$(( $(date +%s) + duration ))
: > "$out"
while [ "$(date +%s)" -lt "$end" ]; do
  pids=$(ps -axo pid=,command= | grep -E "NCESpike.app/NCESpike|simruntime.*(com\.apple\.WebKit\.(WebContent|Networking|GPU)|sirittsd)" | grep -v grep | awk '{print $1}' | paste -sd, -)
  ts=$(date +%H:%M:%S)
  if [ -n "$pids" ]; then
    sockets=$(lsof -nP -i -a -p "$pids" 2>/dev/null | tail -n +2)
    echo "$ts pids=$pids sockets=$(printf '%s' "$sockets" | grep -c . )" >> "$out"
    [ -n "$sockets" ] && printf '%s\n' "$sockets" >> "$out"
  else
    echo "$ts no pids" >> "$out"
  fi
  sleep 0.5
done
