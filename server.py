"""Raina记账本 本地局域网安装服务（仅用于首次将 PWA 安装到 iPhone 桌面）。"""

import http.server
import os
import socket
import socketserver
from functools import partial

PORT = 8765
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))


def get_lan_ip() -> str:
    """获取本机局域网 IP 地址，供同一 Wi-Fi 下的 iPhone 访问。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.168.1.1", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".html": "text/html; charset=utf-8",
    }

    def end_headers(self):
        # 禁止外部嵌入，强化本地隐私边界
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        super().end_headers()


def main():
    lan_ip = get_lan_ip()
    handler = partial(QuietHandler, directory=ROOT_DIR)
    socketserver.TCPServer.allow_reuse_address = True

    with socketserver.TCPServer(("0.0.0.0", PORT), handler) as httpd:
        print("=" * 56)
        print("  Raina记账本 · 纯离线本地安装服务已启动")
        print("=" * 56)
        print(f"  1. 本机预览地址:   http://127.0.0.1:{PORT}")
        print(f"  2. iPhone 访问地址: http://{lan_ip}:{PORT}")
        print("")
        print("  [iPhone 安装步骤]")
        print("  确保 iPhone 与电脑连接同一个 Wi-Fi，用 Safari 打开上面第 2 个地址，")
        print("  点击底部「分享」图标 ->「添加到主屏幕」即可离线使用。")
        print("  安装完成后可关闭此窗口，手机断网也能正常记账！")
        print("=" * 56)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n服务已停止。")


if __name__ == "__main__":
    main()
