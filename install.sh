#!/usr/bin/env bash
# AWS-Panel: automatic Linux install / upgrade. Run as root with Bash.
set -Eeuo pipefail
umask 077
export LC_ALL=C

log() { printf '[AWS-Panel] %s\n' "$*" >&2; }
die() { log "$*"; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }
usage() {
    cat <<'HELP'
用法: bash install.sh [--check] [--upgrade-only] [--ref REF | --source DIR | --bundle DIR]
                       [--name awspanel[-实例名]] [--port PORT]
默认自动识别现有 systemd 或标准 Docker Compose 部署，未安装时创建 systemd 服务。
  --check          只检查部署方式和路径，不下载、安装或重启
  --upgrade-only   没有现有面板时退出
  --ref REF        从 GitHub 获取指定分支、标签或提交，默认 main
  --source DIR     使用本地源码，不会读取源码目录的 .env 或 data
  --bundle DIR     使用可信的本地 Linux 构建目录 (awspanel-backend + frontend/dist)
  --name NAME      独立 systemd 实例名，默认 awspanel
  --port PORT      仅首次安装生效，默认 3001，绑定 127.0.0.1
HELP
}

name=awspanel
port=${AWSPANEL_PORT:-3001}
ref=main
source_dir=
bundle=
check=0
upgrade_only=0
inputs=0
while (($#)); do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --check) check=1 ;;
        --upgrade-only) upgrade_only=1 ;;
        --source|--ref|--bundle|--name|--port)
            [[ -n ${2:-} ]] || die "$1 缺少参数"
            case "$1" in
                --name) name=$2 ;;
                --port) port=$2 ;;
                --ref) ref=$2; inputs=$((inputs+1)) ;;
                --source) source_dir=$2; inputs=$((inputs+1)) ;;
                --bundle) bundle=$2; inputs=$((inputs+1)) ;;
            esac
            shift ;;
        *) die "未知选项 $1，请查看 --help" ;;
    esac
    shift
done
((inputs <= 1)) || die "--source、--ref 和 --bundle 只能选一个"
[[ $name =~ ^awspanel(-[a-z0-9][a-z0-9-]{0,19})?$ ]] || die "无效实例名"
[[ $ref =~ ^[A-Za-z0-9._/-]+$ && $ref != *..* ]] || die "无效版本"
[[ $(uname -s) == Linux && $EUID == 0 ]] || die "请在 Linux 中使用 sudo bash 执行"
case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die "支持 x86_64 和 ARM64" ;;
esac

unit=$name.service
unit_file=/etc/systemd/system/$unit
home=/opt/$name
cache=/var/cache/$name
backup_root=/var/backups/$name
mode=install
work=
backup=
phase=idle
was_running=0
created_user=0
compose=()
old_image=
new_image=
old_pid=

# Never source an operator-supplied .env as shell code.
setting() {
    awk -v key="$1" '
        $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
            sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]]+#.*/, "")
            gsub(/^[[:space:]"\047]+|[[:space:]"\047]+$/, ""); value=$0
        }
        END {print value}
    ' "$home/.env"
}

check_state() {
    [[ -f $home/.env && ! -L $home/.env && -d $home/data && ! -L $home/data ]] ||
        die "未找到标准 .env 和 data 目录，拒绝覆盖已有部署"
    local file
    for file in "$home"/data/{master.key,store.enc.json,store.enc.json.bak}; do
        if [[ -L $file || ( -e $file && ! -f $file ) ]]; then
            die "数据文件必须是普通文件，请先检查 data 目录"
        fi
    done
    if [[ ( -e $home/data/store.enc.json || -e $home/data/store.enc.json.bak ) && ! -s $home/data/store.enc.json ]]; then
        die "加密库为空或丢失，请先恢复 store.enc.json"
    fi
    if [[ ( -e $home/data/master.key || -e $home/data/store.enc.json ) && ! -s $home/data/master.key ]]; then
        die "已有加密库但缺少 master.key，请先恢复密钥"
    fi
    local data
    data=$(setting DATA_DIR)
    [[ -z $data || $data == data || $data == ./data || $data == "$home/data" ||
       ( $mode == compose && $data == /app/data ) ]] || die "检测到自定义 DATA_DIR，未修改部署"
}

detect() {
    local wd exec_path container='' pid_addr configs project mount
    if has systemctl && [[ -d /run/systemd/system ]]; then
        if [[ -n $(systemctl show "$unit" -p FragmentPath --value 2>/dev/null) || -e $unit_file ]]; then
            mode=systemd
        fi
    fi
    if has docker && [[ -S /var/run/docker.sock ]]; then
        container=$(docker ps -aq --filter "name=^/${name}$") || die "不能检查本机 Docker 状态"
    fi
    if [[ -n $container ]]; then
        [[ $mode == install ]] || die "同时检测到同名 systemd 和 Docker 服务，请先处理冲突"
        mode=compose
        home=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$container")
        configs=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container")
        project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$container")
        mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' "$container")
        [[ $home == /* && $home != / && -n $project && $mount == "$home/data" &&
           $configs == "$home/docker-compose.yml" && -f $configs ]] ||
            die "非标准 Compose 部署，拒绝更改容器或卷"
        docker compose version >/dev/null || die "请先安装 Docker Compose 插件"
        compose=(docker compose --project-directory "$home" -p "$project" -f "$configs")
        [[ $("${compose[@]}" config --services) == awspanel ]] || die "只支持独立 awspanel Compose 服务"
        [[ $(docker inspect -f '{{.State.Running}}' "$container") != true ]] || was_running=1
        old_image=$(docker inspect -f '{{.Image}}' "$container")
        check_state
    elif [[ $mode == systemd ]]; then
        wd=$(systemctl show "$unit" -p WorkingDirectory --value)
        exec_path=$(systemctl show "$unit" -p ExecStart --value)
        [[ $wd == "$home" && $exec_path == *"path=$home/awspanel-backend "* &&
           -x $home/awspanel-backend && -f $home/frontend/dist/index.html &&
           ! -L $home && ! -L $home/frontend && ! -L $home/frontend/dist && ! -L $home/awspanel-backend ]] ||
            die "检测到非标准 $unit，未修改文件"
        check_state
        bind=$(setting BIND_ADDR)
        bind=${bind:-127.0.0.1:3001}
        if systemctl is-active -q "$unit"; then
            was_running=1
            old_pid=$(systemctl show "$unit" -p MainPID --value)
            if has ss; then
                pid_addr=$(ss -H -ltnp | awk -v p="pid=$old_pid," 'index($0,p) {print $4;exit}')
                bind=${pid_addr:-$bind}
            fi
        fi
        port=${bind##*:}
    else
        (( ! upgrade_only )) || die "未发现现有面板，已取消升级"
        [[ ! -e $unit_file && ! -L $unit_file && ! -L $home &&
           ( ! -e $home || ( -d $home && -z $(ls -A "$home") ) ) ]] ||
            die "$home 已有文件或服务未被识别，拒绝覆盖"
        if [[ ! -d /run/systemd/system ]] || ! has systemctl; then die "全新安装需要 systemd"; fi
        ! id "$name" &>/dev/null || die "用户 $name 已存在但没有对应面板，拒绝复用"
        if [[ $name == awspanel ]] && { pgrep -x awspanel-backen >/dev/null 2>&1 || [[ -f ./data/master.key && -f ./docker-compose.yml ]]; }; then
            die "发现其他面板进程或数据，请先核对现有部署"
        fi
    fi
    if [[ $mode != compose ]]; then
        if [[ ! $port =~ ^[1-9][0-9]{0,4}$ ]] || (( port > 65535 )); then die "端口无效"; fi
        if (( ! was_running )) && has ss && [[ -n $(ss -H -ltn "sport = :$port") ]]; then
            die "端口 $port 已占用，请指定其他端口"
        fi
    fi
    case $mode in
        install) log "未安装，将首次安装 $unit → $home (127.0.0.1:$port)" ;;
        systemd) log "已识别 systemd，将升级 $unit → $home，保留端口 $port 和原服务配置" ;;
        compose) log "已识别 Docker Compose，将升级 $home，保留原配置与挂载" ;;
    esac
}

dependencies() {
    local packages=() needed=0 lib=0 tool
    if [[ -z $bundle && $mode != compose ]]; then
        for tool in gcc g++ make pkg-config xz; do has "$tool" || lib=1; done
        pkg-config --exists openssl 2>/dev/null || lib=1
    fi
    for tool in curl tar gzip openssl sha256sum; do has "$tool" || needed=1; done
    if [[ $mode != compose ]]; then
        for tool in useradd ss; do has "$tool" || needed=1; done
    fi
    (( needed || lib )) || return 0
    log "安装缺少的构建和运行依赖"
    if has apt-get; then
        packages=(ca-certificates curl openssl tar gzip xz-utils passwd iproute2)
        (( ! lib )) || packages+=(build-essential pkg-config libssl-dev)
        export DEBIAN_FRONTEND=noninteractive
        apt-get update
        apt-get install -y --no-install-recommends "${packages[@]}"
    elif has dnf; then
        packages=(ca-certificates curl openssl tar gzip xz shadow-utils iproute)
        (( ! lib )) || packages+=(gcc gcc-c++ make pkgconf-pkg-config openssl-devel)
        dnf -y install "${packages[@]}"
    else
        die "缺少依赖，自动安装支持 apt 或 dnf 系统"
    fi
}

fetch() {
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 600 -o "$2" "$1"
}

toolchains() {
    # Keep fallback toolchains private to the installer. Never replace system Node or Rust.
    local version nodefile sum
    export PATH="$cache/node/bin:$cache/cargo/bin:$HOME/.cargo/bin:$PATH"
    if [[ -x $cache/cargo/bin/rustup ]]; then
        export RUSTUP_HOME="$cache/rustup" CARGO_HOME="$cache/cargo"
    fi
    version=$(rustc --version 2>/dev/null | awk '{print $2}') || version=
    if ! has cargo || [[ ! $version =~ ^1\.([0-9]+)\. ]] || (( BASH_REMATCH[1] < 89 )); then
        log "安装独立 Rust stable 工具链"
        export RUSTUP_HOME="$cache/rustup" CARGO_HOME="$cache/cargo"
        fetch https://sh.rustup.rs "$work/rustup-init.sh"
        sh "$work/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain stable
        hash -r
    fi
    version=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || version=0
    if ! has npm || (( version < 20 )); then
        log "安装独立 Node.js 22 工具链"
        fetch https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt "$work/node.sha"
        sum=$(awk -v a="$arch" '$2 ~ ("^node-v22[.][0-9]+[.][0-9]+-linux-" a "[.]tar[.]xz$") {print $1, $2}' "$work/node.sha")
        [[ $sum =~ ^[0-9a-f]{64}\ node-v22\. ]] || die "缺少 Node 校验信息"
        nodefile=${sum#* }
        fetch "https://nodejs.org/dist/latest-v22.x/$nodefile" "$work/$nodefile"
        (cd "$work"; printf '%s  %s\n' "${sum%% *}" "$nodefile" | sha256sum -c -)
        mkdir -p "$cache/node"
        tar -xJf "$work/$nodefile" -C "$cache/node" --strip-components=1 --no-same-owner
        hash -r
    fi
}

prepare_source() {
    local dir=$source_dir
    if [[ -z $dir ]]; then
        log "下载 IKUNHEIHIE/AWS-Panel ($ref)"
        fetch "https://codeload.github.com/IKUNHEIHIE/AWS-Panel/tar.gz/$ref" "$work/src.tar.gz"
        mkdir "$work/repo"
        tar -xzf "$work/src.tar.gz" --no-same-owner --strip-components=1 -C "$work/repo"
        dir=$work/repo
    fi
    [[ -f $dir/backend/Cargo.lock && -f $dir/frontend/package-lock.json ]] || die "不是有效的 AWS-Panel 源码目录"
    grep -Eq '^name = "awspanel-backend"[[:space:]]*$' "$dir/backend/Cargo.toml" || die "项目名称不匹配"
    mkdir -p "$work/src/backend" "$work/src/frontend"
    cp -R "$dir"/backend/{Cargo.toml,Cargo.lock,src} "$work/src/backend/"
    cp -R "$dir"/frontend/{index.html,package.json,package-lock.json,tsconfig.json,vite.config.ts,src,public} "$work/src/frontend/"
    if [[ $mode == compose ]]; then
        cp "$dir/Dockerfile" "$work/src/"
    fi
}

build() {
    if [[ $mode == compose ]]; then
        [[ -z $bundle ]] || die "Compose 升级需要源码"
        prepare_source
        new_image=$("${compose[@]}" config --images)
        [[ $new_image == "$(docker inspect -f '{{.Config.Image}}' "$name")" && $new_image != *@* ]] ||
            die "容器镜像与 Compose 配置不一致"
        docker build -t "$name-local:$stamp" "$work/src"
        return
    fi
    if [[ -z $bundle ]]; then
        prepare_source
        toolchains
        log "构建前端 (Node $(node -v))"
        (cd "$work/src/frontend"
            npm ci --include=dev --no-audit --no-fund --cache "$cache/npm"
            npm run build)
        log "构建后端 ($(rustc -V))"
        # Fresh source extraction must invalidate the application crate in a reused Cargo target.
        find "$work/src/backend/src" -type f -exec touch {} +
        (cd "$work/src/backend"
            CARGO_TARGET_DIR="$cache/target" cargo build --release --locked -j "${AWSPANEL_JOBS:-1}")
        bundle=$work/src
        cp "$cache/target/release/awspanel-backend" "$bundle/"
    fi
    [[ -s $bundle/awspanel-backend && -s $bundle/frontend/dist/index.html &&
       -d $bundle/frontend/dist/assets ]] || die "构建目录不完整"
    [[ -z $(find "$bundle/frontend/dist" -type l -print -quit) ]] || die "静态目录含有符号链接"
    install -m 755 "$bundle/awspanel-backend" "$work/server"
    cp -R "$bundle/frontend/dist" "$work/dist"
    chmod -R u=rwX,go=rX "$work/dist"
    # No user data or real credentials during the smoke test.
    mkdir "$work/probe"
    (cd "$work/probe"; env -i PATH="$PATH" BIND_ADDR=127.0.0.1:0 DATA_DIR=./data "$work/server" >probe.log 2>&1 &
        probe=$!
        sleep 1
        if ! kill -0 "$probe" 2>/dev/null; then
            cat probe.log >&2
            die "新版本无法在本机启动，原部署未更改"
        fi
        kill "$probe"
        wait "$probe" || true)
}

health() {
    local body pid
    if [[ $mode == compose ]]; then
        body=$(docker exec "$name" curl -fsS --max-time 3 http://127.0.0.1:3001/api/health) || return 1
    else
        systemctl is-active --quiet "$unit" || return 1
        pid=$(systemctl show "$unit" -p MainPID --value) || return 1
        [[ $pid =~ ^[1-9][0-9]*$ && $(readlink "/proc/$pid/exe") == "$home/awspanel-backend" ]] || return 1
        body=$(curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$port/api/health") || return 1
        curl --noproxy '*' -fsS --max-time 3 -o /dev/null "http://127.0.0.1:$port/" || return 1
    fi
    [[ $body == *'"ok":true'* ]]
}

wait_ready() {
    local i
    for ((i=0; i<25; i++)); do
        if health 2>/dev/null; then
            sleep 1
            if health 2>/dev/null; then return 0; fi
        fi
        sleep 1
    done
    return 1
}

stop_service() {
    if [[ $mode == compose ]]; then
        "${compose[@]}" stop awspanel
    else
        systemctl stop "$unit"
    fi
}
start_service() {
    if [[ $mode == compose ]]; then
        "${compose[@]}" up -d --no-build --pull never --force-recreate --no-deps awspanel
    else
        systemctl start "$unit"
    fi
}

snapshot() {
    install -d -m 700 "$backup_root"
    backup=$backup_root/$stamp
    mkdir "$backup"
    log "已完成构建，开始停服备份 → $backup"
    phase=stopping
    stop_service
    cp -a "$home/.env" "$home/data" "$backup/"
    # cp -a retains permissions from earlier installations, including legacy modes.
    local file
    for file in "$backup/.env" "$backup"/data/{master.key,store.enc.json,store.enc.json.bak}; do
        if [[ -f $file && ! -L $file ]]; then chmod go-rwx "$file"; fi
    done
    if [[ $mode == compose ]]; then
        cp -a "$home/docker-compose.yml" "$backup/"
        docker image tag "$old_image" "$name-local:backup-$stamp"
        printf '%s\n' "$old_image" >"$backup/image-id"
    else
        cp -a "$home/awspanel-backend" "$home/frontend/dist" "$backup/"
        systemctl cat "$unit" >"$backup/unit.txt"
    fi
}

fresh_install() {
    local password
    password=$(openssl rand -hex 24)
    [[ ${#password} == 48 ]] || die "无法生成管理员密码"
    useradd --system --user-group --home-dir "$home" --no-create-home --shell "$(command -v nologin)" "$name"
    created_user=1
    phase=fresh
    install -d -m 755 "$home" "$home/frontend"
    install -d -m 700 -o "$name" -g "$name" "$home/data"
    printf 'REQUIRE_AUTH=true\nADMIN_USERNAME=admin\nADMIN_PASSWORD=%s\nBIND_ADDR=127.0.0.1:%s\nDATA_DIR=%s/data\n' "$password" "$port" "$home" >"$home/.env"
    unset password
    mv "$work/server" "$home/awspanel-backend"
    mv "$work/dist" "$home/frontend/dist"
    cat >"$work/unit" <<UNIT
[Unit]
Description=AWS Panel Self-Hosted Console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$name
Group=$name
WorkingDirectory=$home
EnvironmentFile=$home/.env
ExecStart=$home/awspanel-backend
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$home/data

[Install]
WantedBy=multi-user.target
UNIT
    install -m 644 "$work/unit" "$unit_file"
    systemctl daemon-reload
    systemctl enable --now "$unit"
}

upgrade() {
    snapshot
    phase=switching
    if [[ $mode == compose ]]; then
        docker image tag "$name-local:$stamp" "$new_image"
    else
        mv -T "$home/frontend/dist" "$work/dist-old"
        mv -T "$work/dist" "$home/frontend/dist"
        mv -fT "$work/server" "$home/awspanel-backend"
    fi
    phase=starting
    start_service
}

restore_data() {
    # Stage on the same filesystem. A failed copy must leave the live path intact.
    local stage
    stage=$(mktemp -d "$home/.restore.XXXXXXXX") || return 1
    cp -a "$backup/data" "$stage/data" || return 1
    mv -T "$home/data" "$stage/failed-data" || return 1
    if ! mv -T "$stage/data" "$home/data"; then
        mv -T "$stage/failed-data" "$home/data" || log "请从 $stage/failed-data 恢复原数据"
        return 1
    fi
    if mv -T "$stage/failed-data" "$backup/failed-data"; then
        rmdir "$stage" || true
    else
        log "升级失败时的数据保留在 $stage/failed-data"
    fi
}

rollback() {
    log "部署未通过，正在恢复原状态"
    case $phase in
        fresh)
            if [[ -e $unit_file ]]; then
                systemctl disable --now "$unit" || return 1
                rm -f -- "$unit_file" || return 1
                systemctl daemon-reload || return 1
            fi
            if [[ -d $home ]]; then
                mv -T "$home" "$home.failed-$stamp" || return 1
                log "首次安装失败，保留现场 $home.failed-$stamp"
            fi
            if (( created_user )); then userdel "$name" || return 1; fi
            return 0 ;;
        switching|starting)
            if [[ $mode == compose ]]; then
                if docker container inspect "$name" &>/dev/null; then stop_service || return 1; fi
                docker image tag "$old_image" "$new_image" || return 1
            else
                stop_service || return 1
                if [[ -e $home/frontend/dist ]]; then
                    mv -T "$home/frontend/dist" "$work/dist-failed" || return 1
                fi
                cp -a "$backup/dist" "$home/frontend/dist" || return 1
                cp -afT "$backup/awspanel-backend" "$home/awspanel-backend" || return 1
                systemctl reset-failed "$unit" 2>/dev/null || true
            fi
            # A failure before startup cannot have migrated the data.
            if [[ $phase == starting ]]; then restore_data || return 1; fi ;;
    esac
    if (( was_running )); then
        start_service || return 1
        wait_ready || return 1
    fi
    log "已恢复升级前的版本和运行状态"
}

finish() {
    local rc=$?
    trap - EXIT INT TERM HUP
    set +e
    if [[ $phase != idle ]]; then
        rollback || log "自动恢复失败，请检查服务日志及备份 $backup"
        rc=1
    fi
    if [[ -n $work && $work == /var/tmp/"$name".* ]]; then rm -rf -- "$work"; fi
    exit "$rc"
}

# Parse all deployment steps before starting a long build.
main() {
    if (( check )); then detect; return; fi
    has flock || die "需要 util-linux (flock)"
    exec 9>"/run/$name.install.lock"
    flock -n 9 || die "已有另一项安装或升级正在运行"
    detect
    dependencies
    stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
    work=$(mktemp -d "/var/tmp/$name.XXXXXXXX")
    trap finish EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM HUP
    install -d -m 700 "$cache"
    build
    if [[ $mode == install ]]; then fresh_install; else upgrade; fi
    wait_ready || die "服务健康检查未通过"
    phase=idle
    if [[ $mode == install ]]; then
        log "安装成功，已启用开机自启。管理员 admin，初始随机密码仅写入 $home/.env"
        log "查看初始密码：sudo grep '^ADMIN_PASSWORD=' $home/.env"
    else
        log "升级成功。配置、密钥与数据已保留。备份：$backup"
    fi
    if [[ $mode != compose ]]; then
        log "本机地址 http://127.0.0.1:$port/ ，公网访问请使用 HTTPS 反向代理或 SSH 隧道"
    fi
}

main
