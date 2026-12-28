import asyncio
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import urlencode, urlparse
from urllib.robotparser import RobotFileParser

from appstoreserverlibrary.api_client import AppStoreServerAPIClient, APIException
from appstoreserverlibrary.models.Environment import Environment as AppleEnvironment
from appstoreserverlibrary.models.Status import Status as AppleSubscriptionStatus
from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier, VerificationException
import asyncpg
import feedparser
from cryptography.fernet import Fernet, InvalidToken
from google.oauth2 import service_account as google_service_account
from googleapiclient.discovery import build as google_api_build
from googleapiclient.errors import HttpError as GoogleApiHttpError
import httpx
import jieba
import jieba.posseg as pseg
import jwt
from jwt import PyJWKClient
from janome.tokenizer import Tokenizer as JanomeTokenizer
import pdfplumber
import trafilatura
from docx import Document as DocxDocument
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent
# 本地开发默认用项目里的 data/ 文件夹；部署到 Railway 之类的平台时，把 DATA_DIR
# 这个环境变量指到挂载的持久化磁盘（比如 /data）。这些 JSON 文件现在只在启动时
# 用来做"迁移到 Postgres"的一次性数据源，迁移完之后正常读写都走数据库了。
DATA_DIR = Path(os.environ.get("DATA_DIR") or (BASE_DIR / "data"))
DOCUMENTS_FILE = DATA_DIR / "documents.json"
VOCAB_FILE = DATA_DIR / "vocab.json"
SENTENCE_NOTES_FILE = DATA_DIR / "sentence_notes.json"
USAGE_FILE = DATA_DIR / "api_usage.json"
USERS_FILE = DATA_DIR / "users.json"
SESSIONS_FILE = DATA_DIR / "sessions.json"
FRONTEND_DIR = BASE_DIR / "frontend"
ANDROID_APK_PATH = BASE_DIR / "downloads" / "contextia.apk"

DATA_DIR.mkdir(parents=True, exist_ok=True)

SHEETS_WEBHOOK_URL = os.environ.get("SHEETS_WEBHOOK_URL", "")
SHEETS_TOKEN = os.environ.get("SHEETS_TOKEN", "")

GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET", "")

# Notion 同步：每个用户自己走 OAuth 连接自己的 Notion 工作区，不是站长配一个全局 webhook——
# 跟上面 Google 登录共用同一套"整页跳转期间没有 Authorization header"的 nonce 方案。
# 在 notion.so/my-integrations 建一个 Public 类型的集成拿到这两个值。
NOTION_CLIENT_ID = os.environ.get("NOTION_CLIENT_ID", "")
NOTION_CLIENT_SECRET = os.environ.get("NOTION_CLIENT_SECRET", "")

# Sign in with Apple：iOS App 里有 Google 登录，苹果审核要求必须同时提供 Apple 登录
# (guideline 4.8)。跟 Google 走的是同一套 OAuth authorization-code 流程，但 client_secret
# 不是固定字符串，而是每次现算的一个短期 JWT(用 Apple Developer 后台生成的 .p8 私钥签)。
# APPLE_SERVICES_ID 是网页/混合应用登录用的 Services ID，跟 App 的 Bundle ID(com.contextia.app)
# 是两个不同的标识，要在 Apple Developer 后台单独注册。
APPLE_TEAM_ID = os.environ.get("APPLE_TEAM_ID", "")
APPLE_SERVICES_ID = os.environ.get("APPLE_SERVICES_ID", "")
APPLE_KEY_ID = os.environ.get("APPLE_KEY_ID", "")
# .p8 私钥文件的完整 PEM 内容；有些托管平台的环境变量输入框会把换行压成字面 "\n"，
# 用到的地方会自动把 "\n" 换回真正的换行符，两种粘贴方式都能用。
APPLE_PRIVATE_KEY = os.environ.get("APPLE_PRIVATE_KEY", "")

# 原生 App 壳(Capacitor)发起的 OAuth 登录，成功后不能像网页版那样跳回 /app.html——
# 那样会跳到系统浏览器里的网页版，而不是跳回原生 App。原生登录时前端会带上
# ?platform=ios，回调成功后改成跳这个自定义 URL scheme，原生壳监听 appUrlOpen 接住。
NATIVE_APP_URL_SCHEME = "com.contextia.app"

# Apple 内购(StoreKit)：iOS Pro 订阅解锁"不用自己填 AI Key"——订阅有效期内直接用站长的
# HOUSE_AI_API_KEY，不受免费试用 10 次额度和月度预算的限制(见 resolve_ai_credentials)。
# 用 Apple 官方的 app-store-server-library 校验交易/查订阅状态，不接第三方内购 SaaS，
# 跟这个项目一贯的自托管风格一致。
#
# APPLE_IAP_KEY_ID / APPLE_IAP_ISSUER_ID / APPLE_IAP_PRIVATE_KEY 是 App Store Connect 里
# 单独生成的 "In-App Purchase Key"，跟 Sign in with Apple 那个 key 是两回事。
APPLE_BUNDLE_ID = "com.contextia.app"
APPLE_IAP_KEY_ID = os.environ.get("APPLE_IAP_KEY_ID", "")
APPLE_IAP_ISSUER_ID = os.environ.get("APPLE_IAP_ISSUER_ID", "")
APPLE_IAP_PRIVATE_KEY = os.environ.get("APPLE_IAP_PRIVATE_KEY", "")
# App 首次在 App Store Connect 建好之后才会有这个数字 ID，验证 Production 环境的收据要用到；
# 沙盒测试不需要，账号/App 还没建好之前留空不影响开发。
APPLE_APP_APPLE_ID = os.environ.get("APPLE_APP_APPLE_ID", "")
# Pro 订阅商品在 App Store Connect 里配置时用的 Product ID，要跟这里保持一致。
APPLE_PRO_PRODUCT_ID = os.environ.get("APPLE_PRO_PRODUCT_ID", "com.contextia.app.pro.monthly")
# Apple 的根证书(.cer)，用来验证 App Store 返回的签名数据确实是 Apple 签的、没被篡改。
# 去 https://www.apple.com/certificateauthority/ 下载 "Apple Root CA - G3 Root"，转成
# base64(一行，比如 `base64 -i AppleRootCA-G3.cer | tr -d '\n'`)后填进来；
# 多个证书用逗号分开。
APPLE_IAP_ROOT_CERTS_BASE64 = os.environ.get("APPLE_IAP_ROOT_CERTS_BASE64", "")

# Google Play 内购(Google Play Billing)：跟上面 Apple 那套是完全独立的另一份凭证/客户端，
# 校验 Android 壳(mobile/android)里 capacitor-plugin-cdv-purchase 发起的订阅购买。
# GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 是 Play Console -> 设置 -> API 访问 里关联的
# Google Cloud 项目下创建的服务账号 JSON 密钥(角色至少要有 Play Console 里"查看财务数据"
# 权限)，整份 JSON 文件转成 base64(一行，`base64 -i service-account.json | tr -d '\n'`)
# 后填进来。这个变量没填之前，Android 内购校验直接返回明确的"没配置"错误，不会误判、
# 更不会跳过校验直接放行。
GOOGLE_PLAY_PACKAGE_NAME = os.environ.get("GOOGLE_PLAY_PACKAGE_NAME", "com.contextia.app")
GOOGLE_PLAY_PRO_PRODUCT_ID = os.environ.get("GOOGLE_PLAY_PRO_PRODUCT_ID", "com.contextia.app.pro.monthly")
GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64 = os.environ.get("GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64", "")

TURNSTILE_SITE_KEY = os.environ.get("TURNSTILE_SITE_KEY", "")
TURNSTILE_SECRET_KEY = os.environ.get("TURNSTILE_SECRET_KEY", "")

# 公共体验额度：没填自己 AI Key 的账户，可以先用站长自己出钱的 key 免费调用几次，
# 用完了再提示自己填 key。HOUSE_AI_API_KEY 没配置的话这个功能就是关闭状态，
# 完全不影响"必须自己填 key"这个原有行为。
HOUSE_AI_PROVIDER = os.environ.get("HOUSE_AI_PROVIDER", "deepseek")
HOUSE_AI_API_KEY = os.environ.get("HOUSE_AI_API_KEY", "")
HOUSE_FREE_CALLS_PER_DAY = 30
HOUSE_MONTHLY_BUDGET_USD = float(os.environ.get("HOUSE_MONTHLY_BUDGET_USD", "30"))


# 给 App Review 审核员用的专用测试账号：审核员会连点各种 AI 功能，每天 30 次也可能用完，
# 被判"功能不工作"。名单里的用户名走站长 key，不受每日额度/月度预算限制，也不计入体验用量。
# 靠环境变量配置(逗号分隔的用户名)，不写死在代码里，审核结束后清空这个变量就恢复正常。
REVIEW_ACCOUNT_USERNAMES = {
    u.strip().lower() for u in os.environ.get("REVIEW_ACCOUNT_USERNAMES", "").split(",") if u.strip()
}


def _is_review_account(user: dict) -> bool:
    return (user.get("username") or "").lower() in REVIEW_ACCOUNT_USERNAMES


def _house_calls_used_today(user: dict) -> int:
    today_key = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return user.get("house_calls_today", 0) if user.get("house_calls_date") == today_key else 0

# 变现第一阶段：可选的自愿支持链接（Stripe Payment Link）。没配置就留空，
# 前端"升级到 Pro"面板会自动隐藏这个入口，不会出现点了没反应的死链接。
STRIPE_SUPPORT_LINK_URL = os.environ.get("STRIPE_SUPPORT_LINK_URL", "")

# 通过 Resend 发密码找回邮件：不配置的话 /api/forgot-password 直接返回错误，
# 前端"忘记密码"链接还在，但点了会提示站长还没配置邮件发送。
RESEND_API_KEY = os.environ.get("RESEND_API_KEY", "")
RESEND_FROM_EMAIL = os.environ.get("RESEND_FROM_EMAIL", "Contextia <onboarding@resend.dev>")

DATABASE_URL = os.environ.get("DATABASE_URL", "")

ENCRYPTION_KEY = os.environ.get("ENCRYPTION_KEY", "")
if not ENCRYPTION_KEY:
    raise RuntimeError(
        "没有配置 ENCRYPTION_KEY，没法加密存储用户的 AI API Key。"
        "用 `python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\"` 生成一个，"
        "配到环境变量里(本地 .env / Railway variables)。"
    )
_fernet = Fernet(ENCRYPTION_KEY.encode())


def _encrypt_key(value: str) -> str:
    if not value:
        return value
    return _fernet.encrypt(value.encode()).decode()


def _decrypt_key(value: str) -> str:
    if not value:
        return ""
    try:
        return _fernet.decrypt(value.encode()).decode()
    except InvalidToken:
        return ""


def _is_encrypted(value: str) -> bool:
    if not value:
        return True
    try:
        _fernet.decrypt(value.encode())
        return True
    except InvalidToken:
        return False

app = FastAPI(title="English Reader")

# 限流：按客户端 IP 算(uvicorn 已经配了 --proxy-headers，Railway 边缘代理转发的真实 IP
# 能正确识别到)。主要防的是注册/登录被脚本刷，以及 AI 解析接口被刷导致 API 账单暴涨。
limiter = Limiter(key_func=get_remote_address)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def no_store_api_responses(request, call_next):
    # /api/* 响应带的是登录凭证鉴权后的个人数据，不能被浏览器/中间代理按 URL 缓存，
    # 不然换账号登录或者退出登录之后，可能还读到上一个人登录时缓存下来的响应。
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.url.path in ("/", "/app.html", "/style.css", "/app.js") or request.url.path.startswith("/i18n/"):
        # 前端是纯静态文件、没走构建工具，index.html/style.css/app.js 之前完全没设缓存策略，
        # 浏览器会按启发式规则长期缓存——出现过好几次"部署了新版本，但用户浏览器还在跑
        # 旧的 app.js/style.css，导致新功能点了没反应、页面样式没更新"的问题。
        # no-cache 不是不缓存，是每次都问一下服务器"内容变了吗"(带 ETag 的条件请求，
        # 没变就是很快的 304)，保证只要部署了新版本，下一次打开就一定是新版本。
        response.headers["Cache-Control"] = "no-cache"
    return response


def _read_json(path: Path, default):
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def _write_json(path: Path, data):
    tmp_path = path.with_name(path.name + f".tmp{os.getpid()}")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    tmp_path.replace(path)


# ---------- 数据库(Postgres/Supabase) ----------
# 账号密码、文档、生词、句子笔记、AI 用量都存在 Postgres 里，不再落地成 JSON 文件。
# 第一次启动、且数据库还是空的时候，会自动把 data/*.json 里的旧数据搬进去(见 init_db)。

_pool: Optional[asyncpg.Pool] = None

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    username TEXT UNIQUE,
    password_salt TEXT,
    password_hash TEXT,
    google_id TEXT UNIQUE,
    google_email TEXT,
    apple_id TEXT,
    apple_email TEXT,
    is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    ai_provider TEXT NOT NULL DEFAULT 'deepseek',
    ai_api_keys TEXT NOT NULL DEFAULT '{}',
    sheets_sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    house_calls_used INTEGER NOT NULL DEFAULT 0,
    ui_language TEXT NOT NULL DEFAULT 'en',
    explain_language TEXT NOT NULL DEFAULT 'auto',
    ai_relay_base_url TEXT NOT NULL DEFAULT '',
    ai_relay_model TEXT NOT NULL DEFAULT '',
    immersion_target_language TEXT NOT NULL DEFAULT 'follow',
    immersion_source_priority TEXT NOT NULL DEFAULT 'vocab',
    immersion_exclude_proper_nouns BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS house_calls_used INTEGER NOT NULL DEFAULT 0;
-- 免费体验额度从"每人一次性用完 20 次"改成"每人每天 15 次、每天重置"，house_calls_used
-- 这个老字段留着不用了(历史数据，不再读写)，新加两个字段配合实现每日重置：
-- house_calls_today 是"今天"已经用了几次，house_calls_date 记录这个计数对应的是哪一天，
-- 读取/自增的时候发现日期对不上就当作今天还没用过，不需要另外跑定时任务去清零。
ALTER TABLE users ADD COLUMN IF NOT EXISTS house_calls_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS house_calls_date TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS ui_language TEXT NOT NULL DEFAULT 'en';
ALTER TABLE users ADD COLUMN IF NOT EXISTS explain_language TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_relay_base_url TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_relay_model TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS immersion_target_language TEXT NOT NULL DEFAULT 'follow';
ALTER TABLE users ADD COLUMN IF NOT EXISTS immersion_source_priority TEXT NOT NULL DEFAULT 'vocab';
ALTER TABLE users ADD COLUMN IF NOT EXISTS immersion_exclude_proper_nouns BOOLEAN NOT NULL DEFAULT TRUE;
-- 用户勾选的新闻来源/话题，JSON：{语言: {"sources": [...], "topics": [...]}}；没有某个语言的记录 = 全选
ALTER TABLE users ADD COLUMN IF NOT EXISTS news_prefs TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_email TEXT;
-- 用部分唯一索引而不是列级 UNIQUE 约束，这样才能用 IF NOT EXISTS 安全地对已有部署重复执行；
-- WHERE apple_id IS NOT NULL 让没绑 Apple 账号的用户(apple_id 是 NULL)不受唯一性限制。
CREATE UNIQUE INDEX IF NOT EXISTS users_apple_id_unique_idx ON users (apple_id) WHERE apple_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS house_usage (
    month TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0
);
-- iOS Pro 订阅状态：一个用户最多一条(够用——不支持同一账号绑多个 Apple 订阅)。
-- original_transaction_id 是同一次订阅(含续费)从始至终不变的标识，App Store Server
-- Notifications webhook 靠它找到该更新哪一行(webhook 不知道是哪个 user_id，
-- 只能通过用户之前用 /api/iap/sync 建立过的这个关联反查)。
CREATE TABLE IF NOT EXISTS entitlements (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'ios_iap',
    product_id TEXT NOT NULL,
    original_transaction_id TEXT NOT NULL,
    latest_transaction_id TEXT,
    status TEXT NOT NULL,
    environment TEXT NOT NULL DEFAULT 'Production',
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS entitlements_original_transaction_id_idx
    ON entitlements (original_transaction_id);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    used BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT,
    type TEXT,
    content TEXT,
    source_url TEXT,
    learning_language TEXT NOT NULL DEFAULT 'en',
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS learning_language TEXT NOT NULL DEFAULT 'en';
-- 阅读后理解小测：AI 生成的题目缓存成 JSON 存这里，同一篇文章重新打开小测不用再调一次 AI，
-- 只有用户主动点"换一批"才会重新生成并覆盖这一列。
ALTER TABLE documents ADD COLUMN IF NOT EXISTS quiz_json TEXT;
-- 雅思题型的小测，跟上面普通选择题分开缓存，来回切换不会互相覆盖。
ALTER TABLE documents ADD COLUMN IF NOT EXISTS ielts_quiz_json TEXT;
CREATE TABLE IF NOT EXISTS vocab (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    word TEXT,
    sentence TEXT,
    chinese_meaning TEXT,
    ipa TEXT,
    pos TEXT,
    source_doc TEXT,
    date TEXT,
    learning_language TEXT NOT NULL DEFAULT 'en',
    explain_language TEXT NOT NULL DEFAULT 'zh',
    added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    srs_level INTEGER NOT NULL DEFAULT 0,
    next_review_at TIMESTAMPTZ,
    last_reviewed_at TIMESTAMPTZ
);
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS learning_language TEXT NOT NULL DEFAULT 'en';
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS explain_language TEXT NOT NULL DEFAULT 'zh';
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS srs_level INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS next_review_at TIMESTAMPTZ;
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS last_reviewed_at TIMESTAMPTZ;
ALTER TABLE vocab ADD COLUMN IF NOT EXISTS other_forms TEXT;
CREATE TABLE IF NOT EXISTS sentence_notes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sentence TEXT,
    analysis TEXT,
    source_doc TEXT,
    date TEXT,
    learning_language TEXT NOT NULL DEFAULT 'en',
    explain_language TEXT NOT NULL DEFAULT 'zh',
    added_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE sentence_notes ADD COLUMN IF NOT EXISTS learning_language TEXT NOT NULL DEFAULT 'en';
ALTER TABLE sentence_notes ADD COLUMN IF NOT EXISTS explain_language TEXT NOT NULL DEFAULT 'zh';
CREATE TABLE IF NOT EXISTS api_usage (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, month)
);
CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    activity_type TEXT NOT NULL,
    result TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_activity_log_user_created ON activity_log (user_id, created_at);
CREATE TABLE IF NOT EXISTS user_language_level (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    learning_language TEXT NOT NULL,
    level TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, learning_language)
);
CREATE TABLE IF NOT EXISTS waitlist_signups (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 第三方协同工具同步(Notion 目前是第一个，以后 Google Sheets 也会挂在这张表下)：
-- 每个用户自己的 OAuth token，一个 provider 只留一条最新的连接(重新连接直接覆盖旧的)。
-- target_id/target_label 是连接之后用户选的同步目标(比如 Notion 里的某个页面)，
-- 没选之前是 NULL，这时候即使已连接也先不同步(不知道该写去哪儿)。
CREATE TABLE IF NOT EXISTS integration_connections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    access_token TEXT NOT NULL,
    workspace_name TEXT,
    target_id TEXT,
    target_label TEXT,
    connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, provider)
);
"""


async def get_pool() -> asyncpg.Pool:
    global _pool
    if _pool is None:
        if not DATABASE_URL:
            raise RuntimeError("没有配置 DATABASE_URL，数据库连接不上")
        # statement_cache_size=0：Supabase 的连接池(pgbouncer)在部分模式下不支持
        # 服务端 prepared statement 缓存，关掉这个更保险，不容易踩坑。
        _pool = await asyncpg.create_pool(DATABASE_URL, min_size=1, max_size=5, statement_cache_size=0)
    return _pool


def _serialize_row(row) -> dict:
    d = dict(row)
    for k, v in d.items():
        if isinstance(v, datetime):
            d[k] = v.isoformat()
    return d


def _row_to_user(row) -> Optional[dict]:
    if row is None:
        return None
    d = _serialize_row(row)
    try:
        raw_keys = json.loads(d.get("ai_api_keys") or "{}")
    except json.JSONDecodeError:
        raw_keys = {}
    # AI key 在数据库里是加密存的，读出来这一层统一解密成明文，业务代码不用关心加密细节。
    d["ai_api_keys"] = {k: _decrypt_key(v) for k, v in raw_keys.items()}
    return d


def _parse_dt(s) -> datetime:
    if not s:
        return datetime.now(timezone.utc)
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return datetime.now(timezone.utc)


async def db_get_user_by_id(user_id: str) -> Optional[dict]:
    pool = await get_pool()
    return _row_to_user(await pool.fetchrow("SELECT * FROM users WHERE id=$1", user_id))


async def db_get_user_by_username(username: str) -> Optional[dict]:
    pool = await get_pool()
    return _row_to_user(await pool.fetchrow("SELECT * FROM users WHERE username=$1", username))


async def db_get_user_by_google_id(google_id: str) -> Optional[dict]:
    pool = await get_pool()
    return _row_to_user(await pool.fetchrow("SELECT * FROM users WHERE google_id=$1", google_id))


async def db_get_user_by_apple_id(apple_id: str) -> Optional[dict]:
    pool = await get_pool()
    return _row_to_user(await pool.fetchrow("SELECT * FROM users WHERE apple_id=$1", apple_id))


async def db_get_user_by_email(email: str) -> Optional[dict]:
    pool = await get_pool()
    return _row_to_user(await pool.fetchrow("SELECT * FROM users WHERE lower(email)=lower($1)", email))


async def db_count_users() -> int:
    pool = await get_pool()
    return await pool.fetchval("SELECT count(*) FROM users")


async def db_count_vocab(user_id: str) -> int:
    pool = await get_pool()
    return await pool.fetchval("SELECT count(*) FROM vocab WHERE user_id=$1", user_id)


async def db_count_documents(user_id: str) -> int:
    pool = await get_pool()
    return await pool.fetchval("SELECT count(*) FROM documents WHERE user_id=$1", user_id)


async def db_get_user_level(user_id: str, learning_language: str) -> Optional[str]:
    pool = await get_pool()
    return await pool.fetchval(
        "SELECT level FROM user_language_level WHERE user_id=$1 AND learning_language=$2",
        user_id, learning_language,
    )


async def db_set_user_level(user_id: str, learning_language: str, level: str):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO user_language_level (user_id, learning_language, level)
           VALUES ($1,$2,$3)
           ON CONFLICT (user_id, learning_language) DO UPDATE SET level=$3, updated_at=now()""",
        user_id, learning_language, level,
    )


async def db_get_waitlist_signup(user_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT * FROM waitlist_signups WHERE user_id=$1", user_id)
    return dict(row) if row else None


async def db_upsert_waitlist_signup(user_id: str, email: str):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO waitlist_signups (user_id, email)
           VALUES ($1,$2)
           ON CONFLICT (user_id) DO UPDATE SET email=$2""",
        user_id, email,
    )


async def db_create_user(
    id: str,
    name: str = "",
    username: Optional[str] = None,
    password_salt: Optional[str] = None,
    password_hash: Optional[str] = None,
    google_id: Optional[str] = None,
    google_email: Optional[str] = None,
    apple_id: Optional[str] = None,
    apple_email: Optional[str] = None,
    is_owner: bool = False,
    ai_provider: str = "deepseek",
    ai_api_keys: Optional[dict] = None,
    sheets_sync_enabled: bool = False,
    ui_language: str = "en",
) -> dict:
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO users (id, name, username, password_salt, password_hash, google_id, google_email,
                               apple_id, apple_email, is_owner, ai_provider, ai_api_keys, sheets_sync_enabled,
                               ui_language)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)""",
        id, name, username, password_salt, password_hash, google_id, google_email,
        apple_id, apple_email, is_owner, ai_provider,
        json.dumps({k: _encrypt_key(v) for k, v in (ai_api_keys or {}).items()}),
        sheets_sync_enabled, ui_language,
    )
    return await db_get_user_by_id(id)


async def db_update_user_fields(user_id: str, **fields):
    if not fields:
        return
    pool = await get_pool()
    set_parts = []
    values = []
    i = 1
    for k, v in fields.items():
        if k == "ai_api_keys":
            v = json.dumps({pk: _encrypt_key(pv) for pk, pv in v.items()})
        set_parts.append(f"{k}=${i}")
        values.append(v)
        i += 1
    values.append(user_id)
    await pool.execute(f"UPDATE users SET {', '.join(set_parts)} WHERE id=${i}", *values)


SESSION_TTL_DAYS = 30


async def db_create_session(user_id: str, ttl_days: int = SESSION_TTL_DAYS) -> str:
    pool = await get_pool()
    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(timezone.utc) + timedelta(days=ttl_days)
    # 顺手清掉已经过期的旧 session，不用单独搞个定时任务——这张表本来也没多少行。
    await pool.execute("DELETE FROM sessions WHERE expires_at < now()")
    await pool.execute(
        "INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)", token, user_id, expires_at,
    )
    return token


async def db_delete_session(token: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM sessions WHERE token=$1", token)


async def db_get_session_user(token: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow(
        """SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token=$1 AND s.expires_at > now()""",
        token,
    )
    return _row_to_user(row)


PASSWORD_RESET_TTL_MINUTES = 60


async def db_create_password_reset_token(user_id: str) -> str:
    pool = await get_pool()
    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=PASSWORD_RESET_TTL_MINUTES)
    # 顺手清掉过期/已用过的旧 token，这张表行数很小，不用单独搞定时任务
    await pool.execute("DELETE FROM password_reset_tokens WHERE expires_at < now() OR used")
    await pool.execute(
        "INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES ($1,$2,$3)", token, user_id, expires_at,
    )
    return token


async def db_consume_password_reset_token(token: str) -> Optional[str]:
    """Token 有效且没用过就标记成已用，返回对应的 user_id；否则返回 None。"""
    pool = await get_pool()
    row = await pool.fetchrow(
        """UPDATE password_reset_tokens SET used=TRUE
           WHERE token=$1 AND expires_at > now() AND NOT used
           RETURNING user_id""",
        token,
    )
    return row["user_id"] if row else None


async def db_create_document(record: dict):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO documents (id, user_id, filename, type, content, source_url, learning_language, uploaded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)""",
        record["id"], record["user_id"], record.get("filename"), record.get("type"),
        record.get("content"), record.get("source_url"), record.get("learning_language", "en"),
        _parse_dt(record.get("uploaded_at")),
    )


async def db_list_documents(user_id: str) -> list:
    pool = await get_pool()
    rows = await pool.fetch("SELECT * FROM documents WHERE user_id=$1 ORDER BY uploaded_at", user_id)
    return [_serialize_row(r) for r in rows]


async def db_delete_documents_for_user(user_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM documents WHERE user_id=$1", user_id)


async def db_get_document(doc_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT * FROM documents WHERE id=$1", doc_id)
    return _serialize_row(row) if row else None


async def db_delete_document(doc_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM documents WHERE id=$1", doc_id)


async def db_rename_document(user_id: str, doc_id: str, old_name: str, new_name: str):
    """改文章标题。生词/句子笔记是按标题(source_doc)关联的，所以标题改了，这篇文章名下已存的
    生词和句子笔记要一起改成新标题，不然"从哪篇文章划的"就对不上了。
    如果这个用户还有另一篇同名文章，旧标题仍然有人在用，就不动生词/笔记(它们本来就是按标题模糊归属的)。"""
    pool = await get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            others = await conn.fetchval(
                "SELECT COUNT(*) FROM documents WHERE user_id=$1 AND filename=$2 AND id<>$3",
                user_id, old_name, doc_id,
            )
            await conn.execute("UPDATE documents SET filename=$1 WHERE id=$2 AND user_id=$3", new_name, doc_id, user_id)
            if not others:
                await conn.execute("UPDATE vocab SET source_doc=$1 WHERE user_id=$2 AND source_doc=$3", new_name, user_id, old_name)
                await conn.execute("UPDATE sentence_notes SET source_doc=$1 WHERE user_id=$2 AND source_doc=$3", new_name, user_id, old_name)


async def db_save_document_quiz(doc_id: str, quiz_json: str):
    pool = await get_pool()
    await pool.execute("UPDATE documents SET quiz_json=$1 WHERE id=$2", quiz_json, doc_id)


async def db_save_document_ielts_quiz(doc_id: str, quiz_json: str):
    pool = await get_pool()
    await pool.execute("UPDATE documents SET ielts_quiz_json=$1 WHERE id=$2", quiz_json, doc_id)


async def db_upsert_integration(user_id: str, provider: str, access_token: str, workspace_name: str):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO integration_connections (id, user_id, provider, access_token, workspace_name)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (user_id, provider) DO UPDATE SET
             access_token=EXCLUDED.access_token, workspace_name=EXCLUDED.workspace_name,
             target_id=NULL, target_label=NULL, connected_at=now()""",
        uuid.uuid4().hex[:12], user_id, provider, access_token, workspace_name,
    )


async def db_get_integration(user_id: str, provider: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow(
        "SELECT * FROM integration_connections WHERE user_id=$1 AND provider=$2", user_id, provider,
    )
    return _serialize_row(row) if row else None


async def db_list_integrations(user_id: str) -> list:
    pool = await get_pool()
    rows = await pool.fetch("SELECT * FROM integration_connections WHERE user_id=$1", user_id)
    return [_serialize_row(r) for r in rows]


async def db_set_integration_target(user_id: str, provider: str, target_id: str, target_label: str):
    pool = await get_pool()
    await pool.execute(
        "UPDATE integration_connections SET target_id=$1, target_label=$2 WHERE user_id=$3 AND provider=$4",
        target_id, target_label, user_id, provider,
    )


async def db_delete_integration(user_id: str, provider: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM integration_connections WHERE user_id=$1 AND provider=$2", user_id, provider)


async def db_create_vocab(record: dict):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO vocab (id, user_id, word, sentence, chinese_meaning, ipa, pos, other_forms, source_doc, date,
                               learning_language, explain_language, added_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)""",
        record["id"], record["user_id"], record.get("word"), record.get("sentence"),
        record.get("chinese_meaning"), record.get("ipa"), record.get("pos"), record.get("other_forms"),
        record.get("source_doc"), record.get("date"),
        record.get("learning_language", "en"), record.get("explain_language", "zh"),
        _parse_dt(record.get("added_at")),
    )


async def db_find_vocab_by_word(user_id: str, word: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow(
        "SELECT * FROM vocab WHERE user_id=$1 AND lower(word)=lower($2)", user_id, word.strip(),
    )
    return _serialize_row(row) if row else None


async def db_list_vocab(user_id: str) -> list:
    pool = await get_pool()
    rows = await pool.fetch("SELECT * FROM vocab WHERE user_id=$1 ORDER BY added_at", user_id)
    return [_serialize_row(r) for r in rows]


async def db_get_vocab(item_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT * FROM vocab WHERE id=$1", item_id)
    return _serialize_row(row) if row else None


async def db_delete_vocab(item_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM vocab WHERE id=$1", item_id)


async def db_delete_vocab_for_user(user_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM vocab WHERE user_id=$1", user_id)


async def db_update_vocab_fields(item_id: str, **fields):
    """照抄 db_update_user_fields 的动态 SET 拼装逻辑，改成按 id 更新 vocab 表。"""
    if not fields:
        return
    pool = await get_pool()
    set_parts = []
    values = []
    i = 1
    for k, v in fields.items():
        set_parts.append(f"{k}=${i}")
        values.append(v)
        i += 1
    values.append(item_id)
    await pool.execute(f"UPDATE vocab SET {', '.join(set_parts)} WHERE id=${i}", *values)


# ---------- 生词复习(简化版莱特纳盒子，不做完整 SM-2) ----------

LEITNER_INTERVALS_DAYS = [1, 3, 7, 14, 30, 90]  # 下标即等级 0-5，等级越高间隔越长


def apply_leitner_result(current_level: int, result: str) -> tuple:
    """返回 (新等级, 下次复习时间)。"认识"升一级(封顶 5)，"不认识"直接归零——
    两种情况都用同一个区间表算下次复习时间，等级 0 对应 1 天，归零后自然明天就会再出现。"""
    new_level = min(current_level + 1, 5) if result == "know" else 0
    next_review_at = datetime.now(timezone.utc) + timedelta(days=LEITNER_INTERVALS_DAYS[new_level])
    return new_level, next_review_at


async def db_count_due_vocab_by_language(user_id: str) -> dict:
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT learning_language, count(*) AS n FROM vocab
           WHERE user_id=$1 AND (next_review_at IS NULL OR next_review_at <= now())
           GROUP BY learning_language""",
        user_id,
    )
    return {r["learning_language"]: r["n"] for r in rows}


async def db_list_due_vocab(user_id: str, learning_language: str, limit: int) -> list:
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT * FROM vocab WHERE user_id=$1 AND learning_language=$2
           AND (next_review_at IS NULL OR next_review_at <= now())
           ORDER BY next_review_at NULLS FIRST LIMIT $3""",
        user_id, learning_language, limit,
    )
    return [_serialize_row(r) for r in rows]


# ---------- 活动记录(打卡/统计) ----------


async def db_log_activity(user_id: str, activity_type: str, result: Optional[str] = None):
    pool = await get_pool()
    await pool.execute(
        "INSERT INTO activity_log (id, user_id, activity_type, result) VALUES ($1,$2,$3,$4)",
        uuid.uuid4().hex[:12], user_id, activity_type, result,
    )


async def db_get_activity_dates(user_id: str) -> list:
    """返回该用户有活动记录(不分类型)的所有 UTC 日期。显式转 UTC 而不依赖连接默认时区。"""
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT DISTINCT (created_at AT TIME ZONE 'UTC')::date AS d
           FROM activity_log WHERE user_id=$1""",
        user_id,
    )
    return [r["d"] for r in rows]


def compute_streak_days(activity_dates: set, today) -> int:
    """今天还没有任何活动时不能直接判定"断了"——只要昨天有记录，连续天数依然按
    昨天算，用户今天一有动作数字自然会涨上去。时区统一按 UTC，个人使用场景下
    不需要按用户本地时区精细化。"""
    if today in activity_dates:
        cursor = today
    elif (today - timedelta(days=1)) in activity_dates:
        cursor = today - timedelta(days=1)
    else:
        return 0
    streak = 0
    while cursor in activity_dates:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


async def db_get_review_mark_daily_counts(user_id: str, days: int = 14) -> dict:
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT (created_at AT TIME ZONE 'UTC')::date AS d,
                  count(*) FILTER (WHERE result='know') AS know_count,
                  count(*) FILTER (WHERE result='dont_know') AS dont_know_count
           FROM activity_log
           WHERE user_id=$1 AND activity_type='review_mark'
             AND created_at >= now() - ($2 * interval '1 day')
           GROUP BY d""",
        user_id, days,
    )
    return {r["d"]: {"know_count": r["know_count"], "dont_know_count": r["dont_know_count"]} for r in rows}


async def db_get_signups_by_day(days: int = 14) -> dict:
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT (created_at AT TIME ZONE 'UTC')::date AS d, count(*) AS n
           FROM users WHERE created_at >= now() - ($1 * interval '1 day')
           GROUP BY d""",
        days,
    )
    return {r["d"]: r["n"] for r in rows}


async def db_get_active_users_by_day(days: int = 14) -> dict:
    pool = await get_pool()
    rows = await pool.fetch(
        """SELECT (created_at AT TIME ZONE 'UTC')::date AS d, count(DISTINCT user_id) AS n
           FROM activity_log WHERE created_at >= now() - ($1 * interval '1 day')
           GROUP BY d""",
        days,
    )
    return {r["d"]: r["n"] for r in rows}


async def pool_count_all(table: str) -> int:
    pool = await get_pool()
    return await pool.fetchval(f"SELECT count(*) FROM {table}")


async def db_create_sentence_note(record: dict):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO sentence_notes (id, user_id, sentence, analysis, source_doc, date,
                                        learning_language, explain_language, added_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)""",
        record["id"], record["user_id"], record.get("sentence"), record.get("analysis"),
        record.get("source_doc"), record.get("date"),
        record.get("learning_language", "en"), record.get("explain_language", "zh"),
        _parse_dt(record.get("added_at")),
    )


async def db_list_sentence_notes(user_id: str) -> list:
    pool = await get_pool()
    rows = await pool.fetch("SELECT * FROM sentence_notes WHERE user_id=$1 ORDER BY added_at", user_id)
    return [_serialize_row(r) for r in rows]


async def db_get_sentence_note(item_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT * FROM sentence_notes WHERE id=$1", item_id)
    return _serialize_row(row) if row else None


async def db_update_sentence_note_fields(item_id: str, **fields):
    """照抄 db_update_vocab_fields 的动态 SET 拼装逻辑，改成按 id 更新 sentence_notes 表。"""
    if not fields:
        return
    pool = await get_pool()
    set_parts = []
    values = []
    i = 1
    for k, v in fields.items():
        set_parts.append(f"{k}=${i}")
        values.append(v)
        i += 1
    values.append(item_id)
    await pool.execute(f"UPDATE sentence_notes SET {', '.join(set_parts)} WHERE id=${i}", *values)


async def db_delete_sentence_note(item_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM sentence_notes WHERE id=$1", item_id)


async def db_delete_sentence_notes_for_user(user_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM sentence_notes WHERE user_id=$1", user_id)


async def db_get_usage(user_id: str, month: str) -> dict:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT calls, cost_usd FROM api_usage WHERE user_id=$1 AND month=$2", user_id, month)
    if not row:
        return {"calls": 0, "cost_usd": 0.0}
    return {"calls": row["calls"], "cost_usd": row["cost_usd"]}


async def db_record_api_call(user_id: str, month: str, cost: float):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO api_usage (user_id, month, calls, cost_usd) VALUES ($1,$2,1,$3)
           ON CONFLICT (user_id, month) DO UPDATE
           SET calls = api_usage.calls + 1, cost_usd = api_usage.cost_usd + EXCLUDED.cost_usd""",
        user_id, month, cost,
    )


async def db_get_house_usage(month: str) -> dict:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT calls, cost_usd FROM house_usage WHERE month=$1", month)
    if not row:
        return {"calls": 0, "cost_usd": 0.0}
    return {"calls": row["calls"], "cost_usd": row["cost_usd"]}


async def db_record_house_usage(month: str, cost: float):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO house_usage (month, calls, cost_usd) VALUES ($1,1,$2)
           ON CONFLICT (month) DO UPDATE
           SET calls = house_usage.calls + 1, cost_usd = house_usage.cost_usd + EXCLUDED.cost_usd""",
        month, cost,
    )


async def db_increment_house_calls_used(user_id: str, today_key: str):
    pool = await get_pool()
    # 一条 UPDATE 原子完成"今天第一次用就从 1 开始计、不是今天第一次就 +1"，不用先 SELECT
    # 再判断再 UPDATE 那种两步走的写法(并发下容易漏计/重复计)。
    await pool.execute(
        """UPDATE users SET
               house_calls_today = CASE WHEN house_calls_date = $2 THEN house_calls_today + 1 ELSE 1 END,
               house_calls_date = $2
           WHERE id=$1""",
        user_id, today_key,
    )


async def db_get_entitlement(user_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow("SELECT * FROM entitlements WHERE user_id=$1", user_id)
    return dict(row) if row else None


async def db_has_active_entitlement(user_id: str) -> bool:
    ent = await db_get_entitlement(user_id)
    if not ent or ent["status"] != "active":
        return False
    if ent["expires_at"] and ent["expires_at"] < datetime.now(timezone.utc):
        return False
    return True


async def db_upsert_entitlement_by_user(
    user_id: str, product_id: str, original_transaction_id: str, latest_transaction_id: Optional[str],
    status: str, environment: str, expires_at: Optional[datetime], source: str = "ios_iap",
):
    pool = await get_pool()
    await pool.execute(
        """INSERT INTO entitlements (user_id, product_id, original_transaction_id, latest_transaction_id,
                                      status, environment, expires_at, source, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
           ON CONFLICT (user_id) DO UPDATE SET
             product_id=$2, original_transaction_id=$3, latest_transaction_id=$4,
             status=$5, environment=$6, expires_at=$7, source=$8, updated_at=now()""",
        user_id, product_id, original_transaction_id, latest_transaction_id, status, environment, expires_at, source,
    )


async def db_update_entitlement_by_original_transaction(
    original_transaction_id: str, latest_transaction_id: Optional[str], status: str, expires_at: Optional[datetime],
):
    # App Store Server Notifications webhook 用——这时候不知道是哪个 user_id，只能靠
    # original_transaction_id 找到之前 /api/iap/sync 建立的那一行去更新。如果这个
    # original_transaction_id 从来没被同步关联过任何账号(比如用户还没打开过 App 走一遍
    # 同步)，这里就什么都不做——等用户下次打开 App 走 /api/iap/sync 会重新建立关联。
    pool = await get_pool()
    await pool.execute(
        """UPDATE entitlements SET latest_transaction_id=$2, status=$3, expires_at=$4, updated_at=now()
           WHERE original_transaction_id=$1""",
        original_transaction_id, latest_transaction_id, status, expires_at,
    )


async def db_delete_user(user_id: str):
    pool = await get_pool()
    await pool.execute("DELETE FROM users WHERE id=$1", user_id)


async def db_get_another_user_ordered(exclude_id: str) -> Optional[dict]:
    pool = await get_pool()
    row = await pool.fetchrow(
        "SELECT * FROM users WHERE id != $1 ORDER BY created_at ASC LIMIT 1", exclude_id,
    )
    return _row_to_user(row)


def _normalize_month_usage(month_usage):
    # 兼容改版前的旧格式(以前 month_usage 直接是一个调用次数的数字)——只在从 JSON 迁移时用得到。
    if isinstance(month_usage, (int, float)):
        return {"calls": month_usage, "cost_usd": 0.0}
    return month_usage


async def _migrate_json_to_postgres(conn):
    existing = await conn.fetchval("SELECT count(*) FROM users")
    if existing and existing > 0:
        print("[db] users 表已有数据，跳过 JSON -> Postgres 迁移", flush=True)
        return

    users = _read_json(USERS_FILE, [])
    if not users:
        print("[db] 没有旧的 users.json 数据，数据库从空开始", flush=True)
        return

    print(f"[db] 开始把 {len(users)} 个账号从 JSON 迁移到 Postgres...", flush=True)
    for u in users:
        await conn.execute(
            """INSERT INTO users (id, name, username, password_salt, password_hash, google_id, google_email,
                                   is_owner, ai_provider, ai_api_keys, sheets_sync_enabled)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
               ON CONFLICT (id) DO NOTHING""",
            u["id"], u.get("name", ""), u.get("username"), u.get("password_salt"), u.get("password_hash"),
            u.get("google_id"), u.get("google_email"), bool(u.get("is_owner", False)),
            u.get("ai_provider", "deepseek"), json.dumps({k: _encrypt_key(v) for k, v in (u.get("ai_api_keys") or {}).items()}),
            bool(u.get("sheets_sync_enabled", False)),
        )

    documents = _read_json(DOCUMENTS_FILE, [])
    for d in documents:
        await conn.execute(
            """INSERT INTO documents (id, user_id, filename, type, content, source_url, uploaded_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING""",
            d["id"], d["user_id"], d.get("filename"), d.get("type"), d.get("content"),
            d.get("source_url"), _parse_dt(d.get("uploaded_at")),
        )

    vocab = _read_json(VOCAB_FILE, [])
    for v in vocab:
        await conn.execute(
            """INSERT INTO vocab (id, user_id, word, sentence, chinese_meaning, ipa, pos, source_doc, date, added_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING""",
            v["id"], v["user_id"], v.get("word"), v.get("sentence"), v.get("chinese_meaning"),
            v.get("ipa"), v.get("pos"), v.get("source_doc"), v.get("date"), _parse_dt(v.get("added_at")),
        )

    notes = _read_json(SENTENCE_NOTES_FILE, [])
    for n in notes:
        await conn.execute(
            """INSERT INTO sentence_notes (id, user_id, sentence, analysis, source_doc, date, added_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING""",
            n["id"], n["user_id"], n.get("sentence"), n.get("analysis"), n.get("source_doc"),
            n.get("date"), _parse_dt(n.get("added_at")),
        )

    usage = _read_json(USAGE_FILE, {})
    for user_id, months in usage.items():
        for month, month_usage in months.items():
            mu = _normalize_month_usage(month_usage)
            await conn.execute(
                """INSERT INTO api_usage (user_id, month, calls, cost_usd) VALUES ($1,$2,$3,$4)
                   ON CONFLICT (user_id, month) DO NOTHING""",
                user_id, month, int(mu.get("calls", 0)), float(mu.get("cost_usd", 0.0)),
            )

    print(
        f"[db] 迁移完成：{len(users)} 账号, {len(documents)} 文档, {len(vocab)} 生词, {len(notes)} 句子笔记",
        flush=True,
    )

    # 迁移完成后把旧 JSON 文件改名备份，不删除——留个痕迹，也避免下次启动误判。
    for f in [USERS_FILE, DOCUMENTS_FILE, VOCAB_FILE, SENTENCE_NOTES_FILE, USAGE_FILE, SESSIONS_FILE]:
        if f.exists():
            f.rename(f.with_suffix(f.suffix + ".migrated"))


async def _migrate_encrypt_existing_keys(conn):
    # 一次性/幂等的补丁：把 users.ai_api_keys 里还没加密过的明文 key 加密。已经加密过的
    # 值直接能被 _fernet.decrypt 解出来，会跳过，所以这个函数每次启动跑一遍也没问题。
    rows = await conn.fetch("SELECT id, ai_api_keys FROM users")
    changed = 0
    for row in rows:
        try:
            keys = json.loads(row["ai_api_keys"] or "{}")
        except json.JSONDecodeError:
            continue
        new_keys = {}
        row_changed = False
        for k, v in keys.items():
            if not v or _is_encrypted(v):
                new_keys[k] = v
            else:
                new_keys[k] = _encrypt_key(v)
                row_changed = True
        if row_changed:
            await conn.execute("UPDATE users SET ai_api_keys=$1 WHERE id=$2", json.dumps(new_keys), row["id"])
            changed += 1
    if changed:
        print(f"[db] 把 {changed} 个账号的 AI key 从明文改成加密存储", flush=True)


async def init_db():
    _migrate_legacy_invite_users()
    pool = await get_pool()
    async with pool.acquire() as conn:
        await conn.execute(SCHEMA_SQL)
        await _migrate_json_to_postgres(conn)
        await _migrate_encrypt_existing_keys(conn)


@app.on_event("startup")
async def on_startup():
    await init_db()


# ---------- 用户 / 账号注册登录(用户名密码 + Google 登录，登录后发一个 session token) ----------
# 谁都能自己注册用户名 + 密码，用户名/密码没有任何格式限制。第一个注册/登录的账号自动成为
# 主账号(唯一能开 Google Sheets 同步的账号)。登录成功后发一个 token，之后每次请求带
# Authorization: Bearer <token>；token 存在 Postgres 的 sessions 表里，退出登录时会把
# 对应的 token 删掉。

bearer_scheme = HTTPBearer(auto_error=False)


def _hash_password(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100_000).hex()


@app.get("/api/config")
async def get_public_config():
    # Turnstile site key / Apple Services ID 本来就是要贴到前端页面里的公开值，不是敏感信息
    # (OAuth 的 client_id 从来都是公开的，真正的密钥是只在后端用的私钥，前端拿不到也不需要)，
    # 走接口发而不是写死在 HTML 里，只是为了配置还是统一走环境变量。apple_client_id 只用来
    # 给"Sign in with Apple JS"官方按钮做视觉渲染，真正登录仍然走原来后端这套重定向流程。
    return {"turnstile_site_key": TURNSTILE_SITE_KEY, "apple_client_id": APPLE_SERVICES_ID}


async def _verify_turnstile(token: str, remote_ip: str = "") -> bool:
    if not TURNSTILE_SECRET_KEY:
        return True  # 没配置密钥就跳过校验(本地开发环境没必要强制装验证码)
    if not token:
        return False
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.post(
            "https://challenges.cloudflare.com/turnstile/v0/siteverify",
            data={"secret": TURNSTILE_SECRET_KEY, "response": token, "remoteip": remote_ip},
        )
    if resp.status_code != 200:
        return False
    return bool(resp.json().get("success"))


async def _send_email(to: str, subject: str, html: str):
    if not RESEND_API_KEY:
        raise HTTPException(503, "Email sending isn't configured on this server yet")
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.post(
            "https://api.resend.com/emails",
            headers={"Authorization": f"Bearer {RESEND_API_KEY}"},
            json={"from": RESEND_FROM_EMAIL, "to": [to], "subject": subject, "html": html},
        )
    if resp.status_code >= 300:
        raise HTTPException(502, f"Failed to send email: {resp.text}")


MIN_PASSWORD_LENGTH = 8


def _validate_password_strength(password: str):
    if len(password) < MIN_PASSWORD_LENGTH:
        raise HTTPException(400, f"Password must be at least {MIN_PASSWORD_LENGTH} characters")


EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _validate_email(email: str):
    if not EMAIL_RE.match(email):
        raise HTTPException(400, "That doesn't look like a valid email address")


def _migrate_legacy_invite_users():
    """把改版前"邀请码即凭证"的老账号，自动补上 username/password(初始密码沿用原邀请码)。
    这个函数只操作 JSON 文件，在 Postgres 迁移之前跑，保证迁移过去的数据里没有这种老格式。"""
    users = _read_json(USERS_FILE, [])
    if not users:
        return
    print(
        "[startup] users.json 现有 "
        + str(len(users))
        + " 个账号: "
        + ", ".join(
            f"{u.get('username') or u.get('name')}(密码={'有' if u.get('password_hash') else '无'})" for u in users
        ),
        flush=True,
    )
    existing_usernames = {u.get("username") for u in users if u.get("username")}
    changed = False
    for u in users:
        if u.get("password_hash") or not u.get("invite_code"):
            continue
        base = re.sub(r"[^a-zA-Z0-9]", "", u.get("name", "")).lower() or "user"
        username = base
        n = 1
        while username in existing_usernames:
            n += 1
            username = f"{base}{n}"
        existing_usernames.add(username)
        salt = secrets.token_hex(16)
        u["username"] = username
        u["password_salt"] = salt
        u["password_hash"] = _hash_password(u["invite_code"], salt)
        changed = True
        print(f"[migrate] 账号「{u.get('name','')}」自动分配用户名：{username}（初始密码是原来的邀请码）", flush=True)
    if changed:
        _write_json(USERS_FILE, users)


def _audit(event: str, **fields):
    # 排查"密码莫名其妙变了"这类问题用的审计日志，打到 Railway 的部署日志里，
    # 不落盘、不影响正常功能——纯粹是为了下次万一再出问题时有据可查。
    parts = " ".join(f"{k}={v}" for k, v in fields.items())
    print(f"[audit] {datetime.now(timezone.utc).isoformat()} {event} {parts}", flush=True)


class RegisterRequest(BaseModel):
    username: str
    password: str
    email: str = ""  # 选填，用于以后的邮件找回密码；不填的话就只能用 Google 登录或联系站长手动重置
    turnstile_token: str = ""
    ui_language: str = "en"


@app.post("/api/register")
@limiter.limit("10/minute")
async def register(request: Request, req: RegisterRequest):
    username = req.username.strip()
    password = req.password
    email = req.email.strip()
    if not username or not password:
        raise HTTPException(400, "Username and password are required")
    if not await _verify_turnstile(req.turnstile_token, get_remote_address(request)):
        raise HTTPException(400, "Verification failed, please refresh and try again")
    _validate_password_strength(password)
    if email:
        _validate_email(email)
        if await db_get_user_by_email(email):
            raise HTTPException(400, "This email is already in use by another account")

    if await db_get_user_by_username(username):
        raise HTTPException(400, "This username is already taken, try another one")

    salt = secrets.token_hex(16)
    user_count = await db_count_users()
    new_user = await db_create_user(
        id="u_" + uuid.uuid4().hex[:10],
        name=username,
        username=username,
        password_salt=salt,
        password_hash=_hash_password(password, salt),
        is_owner=(user_count == 0),
        ui_language=req.ui_language if req.ui_language in UI_LANGUAGES else "en",
    )
    if email:
        await db_update_user_fields(new_user["id"], email=email)
        new_user["email"] = email
    _audit("register", user_id=new_user["id"], username=username)
    token = await db_create_session(new_user["id"])
    return {
        "token": token,
        "id": new_user["id"],
        "name": username,
        "is_owner": new_user["is_owner"],
        "ui_language": new_user.get("ui_language", "en"),
        "house_trial_enabled": bool(HOUSE_AI_API_KEY),
        "house_calls_total": HOUSE_FREE_CALLS_PER_DAY,
    }


class LoginRequest(BaseModel):
    username: str
    password: str
    turnstile_token: str = ""


@app.post("/api/login")
@limiter.limit("10/minute")
async def login(request: Request, req: LoginRequest):
    if not await _verify_turnstile(req.turnstile_token, get_remote_address(request)):
        raise HTTPException(400, "Verification failed, please refresh and try again")
    user = await db_get_user_by_username(req.username.strip())
    if not user or not user.get("password_hash"):
        raise HTTPException(401, "Incorrect username or password")
    expected = _hash_password(req.password, user.get("password_salt") or "")
    if not hmac.compare_digest(expected, user["password_hash"]):
        raise HTTPException(401, "Incorrect username or password")
    token = await db_create_session(user["id"])
    return {
        "token": token,
        "id": user["id"],
        "name": user.get("name", ""),
        "is_owner": user.get("is_owner", False),
        "ui_language": user.get("ui_language", "en"),
    }


@app.post("/api/logout")
async def logout(credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme)):
    if credentials:
        await db_delete_session(credentials.credentials)
    return {"ok": True}


class ForgotPasswordRequest(BaseModel):
    email: str


@app.post("/api/forgot-password")
@limiter.limit("5/minute")
async def forgot_password(request: Request, req: ForgotPasswordRequest):
    email = req.email.strip()
    # 不管邮箱存不存在、发信有没有成功都返回同样的提示，不然可以用这个接口去试探
    # "这个邮箱注册过没"，或者从报错知道站长压根没配置邮件发送。
    if email:
        user = await db_get_user_by_email(email)
        if user:
            token = await db_create_password_reset_token(user["id"])
            reset_link = f"{request.base_url}app.html?reset_token={token}"
            try:
                await _send_email(
                    to=email,
                    subject="Reset your Contextia password",
                    html=(
                        f"<p>Someone requested a password reset for your Contextia account.</p>"
                        f'<p><a href="{reset_link}">Click here to set a new password</a> '
                        f"(link expires in {PASSWORD_RESET_TTL_MINUTES} minutes).</p>"
                        f"<p>If this wasn't you, you can safely ignore this email.</p>"
                    ),
                )
            except HTTPException as exc:
                print(f"[forgot-password] failed to send reset email: {exc.detail}", flush=True)
    return {"ok": True}


class ResetPasswordRequest(BaseModel):
    token: str
    new_password: str


@app.post("/api/reset-password")
@limiter.limit("10/minute")
async def reset_password(request: Request, req: ResetPasswordRequest):
    _validate_password_strength(req.new_password)
    user_id = await db_consume_password_reset_token(req.token)
    if not user_id:
        raise HTTPException(400, "This reset link is invalid or has expired, request a new one")
    salt = secrets.token_hex(16)
    await db_update_user_fields(user_id, password_salt=salt, password_hash=_hash_password(req.new_password, salt))
    # 重置密码后把这个账号所有现存 session 都踢掉，防止旧密码泄露时攻击者已经登录的会话还留着
    pool = await get_pool()
    await pool.execute("DELETE FROM sessions WHERE user_id=$1", user_id)
    _audit("reset_password", user_id=user_id)
    return {"ok": True}


async def get_current_user(
    request: Request, credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme)
):
    if not credentials:
        raise HTTPException(401, "Not signed in")
    user = await db_get_session_user(credentials.credentials)
    if not user:
        raise HTTPException(401, "Your session has expired, please sign in again")
    # 原生壳在每个请求上都会带这个 header(见 app.js 的 apiFetch)——不持久化进数据库，
    # 只是这一次请求范围内用来区分"该不该提示用户去填自己的 AI key"：iOS 上免费额度用完
    # 提这个会被苹果判定成引导用户绕开 IAP 付费(Apple 审核实测踩过)，网页版不受这条约束。
    user["_platform"] = request.headers.get("X-Platform", "")
    return user


@app.get("/api/me")
async def get_me(user: dict = Depends(get_current_user)):
    return {
        "id": user["id"],
        "name": user.get("name", ""),
        "is_owner": user.get("is_owner", False),
        "ui_language": user.get("ui_language", "en"),
    }


class ChangePasswordRequest(BaseModel):
    new_password: str


@app.post("/api/change-password")
@limiter.limit("10/minute")
async def change_password(request: Request, req: ChangePasswordRequest, user: dict = Depends(get_current_user)):
    _validate_password_strength(req.new_password)
    salt = secrets.token_hex(16)
    await db_update_user_fields(user["id"], password_salt=salt, password_hash=_hash_password(req.new_password, salt))
    _audit("change_password", user_id=user["id"], username=user.get("username"))
    return {"ok": True}


class ChangeUsernameRequest(BaseModel):
    new_username: str


@app.post("/api/change-username")
async def change_username(req: ChangeUsernameRequest, user: dict = Depends(get_current_user)):
    new_username = req.new_username.strip()
    if not new_username:
        raise HTTPException(400, "New username can't be empty")
    existing = await db_get_user_by_username(new_username)
    if existing and existing["id"] != user["id"]:
        raise HTTPException(400, "This username is already taken, try another one")
    await db_update_user_fields(user["id"], username=new_username, name=new_username)
    _audit("change_username", user_id=user["id"], old_username=user.get("username"), new_username=new_username)
    return {"ok": True, "username": new_username, "name": new_username}


class ChangeEmailRequest(BaseModel):
    new_email: str


@app.post("/api/change-email")
async def change_email(req: ChangeEmailRequest, user: dict = Depends(get_current_user)):
    new_email = req.new_email.strip()
    if not new_email:
        raise HTTPException(400, "New email can't be empty")
    _validate_email(new_email)
    existing = await db_get_user_by_email(new_email)
    if existing and existing["id"] != user["id"]:
        raise HTTPException(400, "This email is already in use by another account")
    await db_update_user_fields(user["id"], email=new_email)
    _audit("change_email", user_id=user["id"], username=user.get("username"))
    return {"ok": True, "email": new_email}


@app.get("/api/account/export")
@limiter.limit("5/minute")
async def export_account_data(request: Request, user: dict = Depends(get_current_user)):
    # 导出的是"你自己能看到的数据"，不包含密码哈希、AI key 这类凭证信息——没必要导出，
    # 导出反而多一份泄露风险。
    documents = await db_list_documents(user["id"])
    vocab = await db_list_vocab(user["id"])
    notes = await db_list_sentence_notes(user["id"])
    month_key = datetime.now().strftime("%Y-%m")
    usage = await db_get_usage(user["id"], month_key)
    return {
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "account": {
            "id": user["id"],
            "username": user.get("username"),
            "name": user.get("name"),
            "email": user.get("email") or None,
            "google_email": user.get("google_email") or None,
            "is_owner": user.get("is_owner", False),
            "ai_provider": user.get("ai_provider"),
            "sheets_sync_enabled": user.get("sheets_sync_enabled", False),
        },
        "documents": documents,
        "vocab": vocab,
        "sentence_notes": notes,
        "usage_this_month": usage,
    }


@app.delete("/api/account")
@limiter.limit("5/minute")
async def delete_account(request: Request, user: dict = Depends(get_current_user)):
    # 主账号删号的话先把主账号身份转给另一个还在的账号(按注册时间挑最早的那个)，
    # 不然 Google Sheets 同步开关这些主账号专属功能就没人能用了。
    if user.get("is_owner"):
        successor = await db_get_another_user_ordered(user["id"])
        if successor:
            await db_update_user_fields(successor["id"], is_owner=True)
            _audit("owner_transfer", from_user_id=user["id"], to_user_id=successor["id"])
    await db_delete_user(user["id"])
    _audit("account_deleted", user_id=user["id"], username=user.get("username"))
    return {"ok": True}


# ---------- Google 登录 / 关联 ----------
# 谷歌登录默认按 google_id 查/建账号，跟用户名密码账号是分开的。要让"同一个账号既能用
# 用户名密码登录、也能用 Google 登录"，需要显式关联：已登录用户在设置面板点"关联 Google
# 账号"，走一遍 OAuth，把拿到的 google_id 写到当前账号上，而不是新建/登录到别的账号。
# 由于 OAuth 是整页跳转，中途拿不到 Authorization header，所以先用一个短期一次性 nonce
# (通过已登录状态的 POST 请求换到)把"是谁在发起关联"这件事传过去，再带着 nonce 跳转。

_pending_oauth_states: dict = {}  # state -> {"ts": 时间, "link_user_id": 关联目标账号id或None, "platform": ""或"ios"}
_pending_link_nonces: dict = {}  # nonce -> {"ts": 时间, "user_id": ...}


def _cleanup_stale(d: dict, max_age_seconds: int = 600):
    now = datetime.now(timezone.utc)
    stale = [k for k, v in d.items() if (now - v["ts"]).total_seconds() > max_age_seconds]
    for k in stale:
        d.pop(k, None)


def _new_oauth_state(link_user_id: Optional[str] = None, platform: str = "") -> str:
    _cleanup_stale(_pending_oauth_states)
    state = secrets.token_urlsafe(16)
    _pending_oauth_states[state] = {
        "ts": datetime.now(timezone.utc), "link_user_id": link_user_id, "platform": platform,
    }
    return state


def _oauth_success_redirect(platform: str, token: str, extra_hash_params: str = "") -> RedirectResponse:
    # 网页版整页跳回 /app.html，靠 URL fragment 里的 token 完成登录(见 app.js 里解析
    # location.hash 那段)。原生壳里不能这么跳——那样是跳进系统浏览器里的网页版，不是
    # 跳回 App，所以改跳一个自定义 URL scheme，原生壳里 App 插件的 appUrlOpen 监听器接住。
    #
    # status_code 必须显式指定成 303：Apple 的回调是 POST 过来的(response_mode=form_post)，
    # RedirectResponse 不传 status_code 时默认是 307，307 会让浏览器带着原来的 POST 方法
    # 重新请求这里跳转的目标地址——而 /app.html 只认 GET，于是变成 405 Method Not Allowed。
    # 303 是标准的 "Post/Redirect/Get" 做法，明确告诉浏览器改用 GET 去拿跳转结果。
    # Google 回调走的是 GET，同样用 303 不受影响(GET 跳转后还是 GET)。
    suffix = f"&{extra_hash_params}" if extra_hash_params else ""
    if platform == "ios":
        return RedirectResponse(f"{NATIVE_APP_URL_SCHEME}://oauth-callback#token={token}{suffix}", status_code=303)
    return RedirectResponse(f"/app.html#token={token}{suffix}", status_code=303)


@app.post("/api/auth/google/link-init")
@limiter.limit("10/minute")
async def google_link_init(request: Request, user: dict = Depends(get_current_user)):
    _cleanup_stale(_pending_link_nonces)
    nonce = secrets.token_urlsafe(24)
    _pending_link_nonces[nonce] = {"ts": datetime.now(timezone.utc), "user_id": user["id"]}
    return {"nonce": nonce}


@app.get("/api/auth/google/login")
async def google_login(request: Request, link_nonce: str = "", platform: str = ""):
    if not GOOGLE_CLIENT_ID:
        raise HTTPException(500, "This deployment hasn't configured Google sign-in (missing GOOGLE_CLIENT_ID)")

    link_user_id = None
    if link_nonce:
        entry = _pending_link_nonces.pop(link_nonce, None)
        if not entry:
            raise HTTPException(400, "This link request has expired, go back to Settings and try again")
        link_user_id = entry["user_id"]

    state = _new_oauth_state(link_user_id=link_user_id, platform=platform)
    redirect_uri = str(request.base_url) + "api/auth/google/callback"
    params = {
        "client_id": GOOGLE_CLIENT_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "prompt": "select_account",
    }
    return RedirectResponse("https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(params))


@app.get("/api/auth/google/callback")
async def google_callback(request: Request, code: str = "", state: str = "", error: str = ""):
    if error:
        raise HTTPException(400, f"Google sign-in failed: {error}")
    if not state or state not in _pending_oauth_states:
        raise HTTPException(400, "Sign-in session expired, click \"Sign in with Google\" again")
    state_entry = _pending_oauth_states.pop(state)
    link_user_id = state_entry.get("link_user_id")
    platform = state_entry.get("platform", "")

    redirect_uri = str(request.base_url) + "api/auth/google/callback"
    async with httpx.AsyncClient(timeout=15) as client:
        token_resp = await client.post(
            "https://oauth2.googleapis.com/token",
            data={
                "code": code,
                "client_id": GOOGLE_CLIENT_ID,
                "client_secret": GOOGLE_CLIENT_SECRET,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
    if token_resp.status_code != 200:
        raise HTTPException(400, f"Failed to exchange Google login token: {token_resp.text}")
    google_access_token = token_resp.json().get("access_token", "")

    async with httpx.AsyncClient(timeout=15) as client:
        profile_resp = await client.get(
            "https://www.googleapis.com/oauth2/v3/userinfo",
            headers={"Authorization": f"Bearer {google_access_token}"},
        )
    if profile_resp.status_code != 200:
        raise HTTPException(400, "Couldn't fetch Google account info")
    profile = profile_resp.json()
    google_id = profile.get("sub", "")
    email = profile.get("email", "")
    name = profile.get("name") or email or "Google user"
    if not google_id:
        raise HTTPException(400, "Google account info is missing a user ID")

    if link_user_id:
        # 关联流程：把这个 google_id 绑到当前登录的账号上，而不是新建/登录到别的账号。
        # 如果这个 google_id 之前绑在另一个账号上(比如之前误建了个空的 Google 账号)，
        # 就把它从旧账号上摘下来，改绑到这次要关联的账号——反正 Google 身份认证本身
        # 已经证明了操作者对这个 Google 账号有控制权，重新指向不算越权。
        target = await db_get_user_by_id(link_user_id)
        if not target:
            raise HTTPException(400, "The account you're linking no longer exists, sign in again and retry")
        existing_owner = await db_get_user_by_google_id(google_id)
        if existing_owner and existing_owner["id"] != link_user_id:
            await db_update_user_fields(existing_owner["id"], google_id=None, google_email=None)
            _audit("google_unlink", user_id=existing_owner["id"], google_email=email)
        await db_update_user_fields(link_user_id, google_id=google_id, google_email=email)
        _audit("google_link", user_id=link_user_id, google_email=email)
        token = await db_create_session(link_user_id)
        return _oauth_success_redirect(platform, token, "google_linked=1")

    user = await db_get_user_by_google_id(google_id)
    if not user:
        user_count = await db_count_users()
        user = await db_create_user(
            id="u_" + uuid.uuid4().hex[:10],
            name=name,
            google_id=google_id,
            google_email=email,
            is_owner=(user_count == 0),
        )
        _audit("google_register", user_id=user["id"], google_email=email)

    token = await db_create_session(user["id"])
    return _oauth_success_redirect(platform, token)


# ---------- Apple 登录 / 关联(Sign in with Apple) ----------
# 结构跟上面的 Google 登录基本对称，区别有两个：
# 1. Apple 的 client_secret 不是固定字符串，是每次现算一个短期 JWT(见 _apple_client_secret)。
# 2. 因为请求了 name/email scope，Apple 规定回调必须用 response_mode=form_post(POST 表单)，
#    不能像 Google 那样简单地 GET 带 query string 回调。

_apple_jwks_client = PyJWKClient("https://appleid.apple.com/auth/keys")


def _apple_client_secret() -> str:
    if not (APPLE_TEAM_ID and APPLE_SERVICES_ID and APPLE_KEY_ID and APPLE_PRIVATE_KEY):
        raise HTTPException(
            500,
            "This deployment hasn't configured Sign in with Apple "
            "(missing APPLE_TEAM_ID/APPLE_SERVICES_ID/APPLE_KEY_ID/APPLE_PRIVATE_KEY)",
        )
    now = datetime.now(timezone.utc)
    private_key = APPLE_PRIVATE_KEY.replace("\\n", "\n")
    return jwt.encode(
        {
            "iss": APPLE_TEAM_ID,
            "iat": now,
            "exp": now + timedelta(minutes=30),
            "aud": "https://appleid.apple.com",
            "sub": APPLE_SERVICES_ID,
        },
        private_key,
        algorithm="ES256",
        headers={"kid": APPLE_KEY_ID},
    )


@app.post("/api/auth/apple/link-init")
@limiter.limit("10/minute")
async def apple_link_init(request: Request, user: dict = Depends(get_current_user)):
    _cleanup_stale(_pending_link_nonces)
    nonce = secrets.token_urlsafe(24)
    _pending_link_nonces[nonce] = {"ts": datetime.now(timezone.utc), "user_id": user["id"]}
    return {"nonce": nonce}


@app.get("/api/auth/apple/login")
async def apple_login(request: Request, link_nonce: str = "", platform: str = ""):
    if not APPLE_SERVICES_ID:
        raise HTTPException(500, "This deployment hasn't configured Sign in with Apple (missing APPLE_SERVICES_ID)")

    link_user_id = None
    if link_nonce:
        entry = _pending_link_nonces.pop(link_nonce, None)
        if not entry:
            raise HTTPException(400, "This link request has expired, go back to Settings and try again")
        link_user_id = entry["user_id"]

    state = _new_oauth_state(link_user_id=link_user_id, platform=platform)
    redirect_uri = str(request.base_url) + "api/auth/apple/callback"
    params = {
        "client_id": APPLE_SERVICES_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "response_mode": "form_post",
        "scope": "name email",
        "state": state,
    }
    return RedirectResponse("https://appleid.apple.com/auth/authorize?" + urlencode(params))


@app.post("/api/auth/apple/callback")
async def apple_callback(
    request: Request,
    code: str = Form(""),
    state: str = Form(""),
    error: str = Form(""),
    user: str = Form(""),  # 只有账号第一次授权这个 App 的时候 Apple 才会带这个字段(JSON 字符串，含姓名)
):
    if error:
        raise HTTPException(400, f"Sign in with Apple failed: {error}")
    if not state or state not in _pending_oauth_states:
        raise HTTPException(400, "Sign-in session expired, click \"Sign in with Apple\" again")
    state_entry = _pending_oauth_states.pop(state)
    link_user_id = state_entry.get("link_user_id")
    platform = state_entry.get("platform", "")

    redirect_uri = str(request.base_url) + "api/auth/apple/callback"
    client_secret = _apple_client_secret()
    async with httpx.AsyncClient(timeout=15) as client:
        token_resp = await client.post(
            "https://appleid.apple.com/auth/token",
            data={
                "code": code,
                "client_id": APPLE_SERVICES_ID,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
    if token_resp.status_code != 200:
        raise HTTPException(400, f"Failed to exchange Apple login token: {token_resp.text}")
    id_token = token_resp.json().get("id_token", "")
    if not id_token:
        raise HTTPException(400, "Apple didn't return an id_token")

    # id_token 是 Apple 签发的 JWT，用 Apple 公开的 JWKS 验证签名，而不是直接信任内容——
    # 这一步确认 token 确实是 Apple 签的，没被中间篡改。
    try:
        signing_key = _apple_jwks_client.get_signing_key_from_jwt(id_token)
        claims = jwt.decode(
            id_token, signing_key.key, algorithms=["RS256"],
            audience=APPLE_SERVICES_ID, issuer="https://appleid.apple.com",
        )
    except jwt.InvalidTokenError as exc:
        raise HTTPException(400, f"Couldn't verify Apple account info: {exc}")

    apple_id = claims.get("sub", "")
    email = claims.get("email", "")
    if not apple_id:
        raise HTTPException(400, "Apple account info is missing a user ID")

    # 姓名只在第一次授权时随 `user` 表单字段带过来一次，之后 Apple 不会再重复给，
    # 拿不到就退化成邮箱、再退化成一个占位名字(跟 Google 那边的兜底逻辑一致)。
    name = ""
    if user:
        try:
            name_obj = json.loads(user).get("name") or {}
            name = " ".join(filter(None, [name_obj.get("firstName"), name_obj.get("lastName")])).strip()
        except (json.JSONDecodeError, AttributeError):
            pass
    name = name or email or "Apple user"

    if link_user_id:
        # 关联流程，跟 Google 那边同样的逻辑：见上面 google_callback 里的中文注释。
        target = await db_get_user_by_id(link_user_id)
        if not target:
            raise HTTPException(400, "The account you're linking no longer exists, sign in again and retry")
        existing_owner = await db_get_user_by_apple_id(apple_id)
        if existing_owner and existing_owner["id"] != link_user_id:
            await db_update_user_fields(existing_owner["id"], apple_id=None, apple_email=None)
            _audit("apple_unlink", user_id=existing_owner["id"], apple_email=email)
        await db_update_user_fields(link_user_id, apple_id=apple_id, apple_email=email)
        _audit("apple_link", user_id=link_user_id, apple_email=email)
        token = await db_create_session(link_user_id)
        return _oauth_success_redirect(platform, token, "apple_linked=1")

    existing_user = await db_get_user_by_apple_id(apple_id)
    if not existing_user:
        user_count = await db_count_users()
        existing_user = await db_create_user(
            id="u_" + uuid.uuid4().hex[:10],
            name=name,
            apple_id=apple_id,
            apple_email=email,
            is_owner=(user_count == 0),
        )
        _audit("apple_register", user_id=existing_user["id"], apple_email=email)

    token = await db_create_session(existing_user["id"])
    return _oauth_success_redirect(platform, token)


# ---------- Apple 内购(StoreKit) ----------
# 用 Apple 官方的 app-store-server-library 校验订阅状态，不接第三方内购 SaaS。
# 两条路径都会走到这里：
#   1. App 内买完之后，前端主动调 /api/iap/sync 把 transaction id 发过来同步一次
#   2. Apple 的 App Store Server Notifications V2 webhook 在续费/取消/退款时主动推给
#      /api/iap/notifications，不用等用户再打开 App
# 两条路径最终都落到同一张 entitlements 表。


def _apple_iap_configured() -> bool:
    return bool(APPLE_IAP_KEY_ID and APPLE_IAP_ISSUER_ID and APPLE_IAP_PRIVATE_KEY and APPLE_IAP_ROOT_CERTS_BASE64)


_apple_iap_api_clients: dict = {}  # AppleEnvironment -> AppStoreServerAPIClient，懒加载缓存
_apple_iap_verifiers: dict = {}  # AppleEnvironment -> SignedDataVerifier


def _apple_iap_signing_key() -> bytes:
    return APPLE_IAP_PRIVATE_KEY.replace("\\n", "\n").encode()


def _apple_iap_root_certs() -> list:
    return [base64.b64decode(c.strip()) for c in APPLE_IAP_ROOT_CERTS_BASE64.split(",") if c.strip()]


def _apple_iap_api_client(environment: AppleEnvironment) -> AppStoreServerAPIClient:
    if environment not in _apple_iap_api_clients:
        _apple_iap_api_clients[environment] = AppStoreServerAPIClient(
            _apple_iap_signing_key(), APPLE_IAP_KEY_ID, APPLE_IAP_ISSUER_ID, APPLE_BUNDLE_ID, environment,
        )
    return _apple_iap_api_clients[environment]


def _apple_iap_verifier(environment: AppleEnvironment) -> SignedDataVerifier:
    if environment not in _apple_iap_verifiers:
        app_apple_id = int(APPLE_APP_APPLE_ID) if APPLE_APP_APPLE_ID else None
        _apple_iap_verifiers[environment] = SignedDataVerifier(
            _apple_iap_root_certs(), True, environment, APPLE_BUNDLE_ID, app_apple_id,
        )
    return _apple_iap_verifiers[environment]


def _map_apple_status(status: Optional[AppleSubscriptionStatus]) -> str:
    # BILLING_GRACE_PERIOD(续费扣款失败、Apple 给的宽限期)按 Apple 的建议照常提供服务，
    # 归到 active 里；BILLING_RETRY(宽限期也过了，还在重试扣款)不算 active。
    if status in (AppleSubscriptionStatus.ACTIVE, AppleSubscriptionStatus.BILLING_GRACE_PERIOD):
        return "active"
    if status == AppleSubscriptionStatus.REVOKED:
        return "revoked"
    if status == AppleSubscriptionStatus.BILLING_RETRY:
        return "billing_retry"
    return "expired"


async def _fetch_subscription_status(transaction_id: str):
    # 先按 Production 查；TestFlight/沙盒测试产生的 transaction id 在生产环境查不到，
    # Apple 会返回 404，这时候退回 Sandbox 再查一次——这是 Apple 官方文档推荐的处理方式，
    # 不需要客户端自己告诉后端"这是沙盒交易"。
    try:
        resp = _apple_iap_api_client(AppleEnvironment.PRODUCTION).get_all_subscription_statuses(transaction_id)
        return resp, AppleEnvironment.PRODUCTION
    except APIException as exc:
        if exc.http_status_code != 404:
            raise
    resp = _apple_iap_api_client(AppleEnvironment.SANDBOX).get_all_subscription_statuses(transaction_id)
    return resp, AppleEnvironment.SANDBOX


_google_play_client = None  # androidpublisher API client，懒加载缓存，跟 Apple 那边的 _apple_iap_api_clients 是同一个思路


def _google_play_configured() -> bool:
    return bool(GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64)


def _google_play_api_client():
    global _google_play_client
    if _google_play_client is None:
        info = json.loads(base64.b64decode(GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64))
        credentials = google_service_account.Credentials.from_service_account_info(
            info, scopes=["https://www.googleapis.com/auth/androidpublisher"],
        )
        _google_play_client = google_api_build("androidpublisher", "v3", credentials=credentials, cache_discovery=False)
    return _google_play_client


def _map_google_play_state(state: Optional[str]) -> str:
    # purchases.subscriptionsv2.get 返回的 subscriptionState 取值：
    # https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2
    if state in ("SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"):
        return "active"
    if state == "SUBSCRIPTION_STATE_ON_HOLD":
        return "billing_retry"
    if state == "SUBSCRIPTION_STATE_REVOKED":
        return "revoked"
    return "expired"  # CANCELED / EXPIRED / PAUSED / PENDING 都当作没有有效 Pro 权限处理


async def _fetch_google_play_subscription(purchase_token: str) -> dict:
    # google-api-python-client 是同步库，没有原生 asyncio 支持；这个项目里 Apple 那套
    # (appstoreserverlibrary)也是在 async def 里直接同步调用，量级(几十次/分钟的限流)不值得
    # 为了这个再引入 run_in_executor，保持跟 Apple 那边一致的写法。
    client = _google_play_api_client()
    request = client.purchases().subscriptionsv2().get(
        packageName=GOOGLE_PLAY_PACKAGE_NAME, token=purchase_token,
    )
    return request.execute()


async def _entitlement_response(user_id: str) -> dict:
    ent = await db_get_entitlement(user_id)
    return {
        "is_pro": await db_has_active_entitlement(user_id),
        "product_id": ent["product_id"] if ent else None,
        "status": ent["status"] if ent else None,
        "expires_at": ent["expires_at"].isoformat() if ent and ent["expires_at"] else None,
    }


@app.get("/api/entitlement")
async def get_entitlement(user: dict = Depends(get_current_user)):
    return await _entitlement_response(user["id"])


class IAPSyncRequest(BaseModel):
    transaction_id: str
    # Android 壳(Google Play Billing)发起同步时会带上这两个字段；不填按 iOS 处理，兼容现有的
    # iOS 客户端(旧版本永远不会带这两个字段)。purchase_token 才是 Google Play Developer API
    # 校验用的凭证，transaction_id 在 Android 上只是展示/去重用的一个标识(cdv-purchase 里
    # 没有 orderId 时会直接拿 purchaseToken 当 transactionId，两者可能相同)。
    platform: str = "apple_appstore"
    purchase_token: Optional[str] = None


async def _iap_sync_apple(user: dict, req: IAPSyncRequest) -> dict:
    if not _apple_iap_configured():
        raise HTTPException(500, "This deployment hasn't configured Apple in-app purchases")

    try:
        status_resp, environment = await _fetch_subscription_status(req.transaction_id)
    except APIException as exc:
        raise HTTPException(400, f"Couldn't verify purchase with Apple: {exc.error_message or exc.http_status_code}")

    # 拿到的是这个用户所有订阅群组的状态，只挑我们自己这个 Pro 商品那一条(同一个订阅群组
    # 里只会有一条最新记录，理论上不会有多条同时匹配)。
    verifier = _apple_iap_verifier(environment)
    matched = None
    for group in status_resp.data or []:
        for txn in group.lastTransactions or []:
            if not txn.signedTransactionInfo:
                continue
            try:
                payload = verifier.verify_and_decode_signed_transaction(txn.signedTransactionInfo)
            except VerificationException:
                continue
            if payload.productId == APPLE_PRO_PRODUCT_ID:
                matched = (txn, payload)
                break
        if matched:
            break

    if not matched:
        raise HTTPException(400, "No matching subscription found for this transaction")

    txn, payload = matched
    expires_at = (
        datetime.fromtimestamp(payload.expiresDate / 1000, tz=timezone.utc) if payload.expiresDate else None
    )
    status = _map_apple_status(txn.status)
    await db_upsert_entitlement_by_user(
        user_id=user["id"],
        product_id=payload.productId,
        original_transaction_id=txn.originalTransactionId,
        latest_transaction_id=payload.transactionId,
        status=status,
        environment=environment.value,
        expires_at=expires_at,
        source="ios_iap",
    )
    _audit("iap_sync", user_id=user["id"], platform="ios", product_id=payload.productId, status=status)
    return await _entitlement_response(user["id"])


async def _iap_sync_google_play(user: dict, req: IAPSyncRequest) -> dict:
    if not _google_play_configured():
        raise HTTPException(500, "This deployment hasn't configured Google Play in-app purchases")

    purchase_token = req.purchase_token or req.transaction_id
    if not purchase_token:
        raise HTTPException(400, "Missing purchase token")

    try:
        subscription = await _fetch_google_play_subscription(purchase_token)
    except GoogleApiHttpError as exc:
        raise HTTPException(400, f"Couldn't verify purchase with Google Play: {exc.reason or exc.status_code}")

    # subscriptionsv2.get 一次返回这个 purchase token 名下所有 line item(比如升降级、多个
    # base plan)，只挑我们自己这个 Pro 商品那一条；理论上一个 token 不会同时匹配多条。
    line_items = subscription.get("lineItems") or []
    matched = next((li for li in line_items if li.get("productId") == GOOGLE_PLAY_PRO_PRODUCT_ID), None)
    if not matched:
        raise HTTPException(400, "No matching subscription found for this purchase")

    expiry_time = matched.get("expiryTime")
    expires_at = datetime.fromisoformat(expiry_time.replace("Z", "+00:00")) if expiry_time else None
    status = _map_google_play_state(subscription.get("subscriptionState"))
    # Google Play 的 purchaseToken 在同一份订阅的生命周期里(直到用户取消重新订阅)是稳定的，
    # 拿它当 entitlements 表里 Apple 那边 original_transaction_id 扮演的"稳定标识"角色；
    # latestOrderId 每次续费会变，对应 Apple 的 latest_transaction_id。
    await db_upsert_entitlement_by_user(
        user_id=user["id"],
        product_id=GOOGLE_PLAY_PRO_PRODUCT_ID,
        original_transaction_id=purchase_token,
        latest_transaction_id=subscription.get("latestOrderId"),
        status=status,
        environment="Sandbox" if subscription.get("testPurchase") else "Production",
        expires_at=expires_at,
        source="android_iap",
    )
    _audit("iap_sync", user_id=user["id"], platform="android", product_id=GOOGLE_PLAY_PRO_PRODUCT_ID, status=status)
    return await _entitlement_response(user["id"])


@app.post("/api/iap/sync")
@limiter.limit("20/minute")
async def iap_sync(request: Request, req: IAPSyncRequest, user: dict = Depends(get_current_user)):
    if req.platform == "google_play":
        return await _iap_sync_google_play(user, req)
    return await _iap_sync_apple(user, req)


class IAPNotificationBody(BaseModel):
    signedPayload: str


@app.post("/api/iap/notifications")
async def iap_notifications(body: IAPNotificationBody):
    # 这个接口没有账号认证——是 Apple 服务器直接调用的 webhook，安全性靠验证
    # signedPayload 的签名(SignedDataVerifier 会顺着证书链一路验到 Apple 的根证书)，
    # 不是靠登录态。要在 App Store Connect 里把这个接口的完整 URL 配成
    # "App Store Server Notifications V2" 的地址。
    if not _apple_iap_configured():
        raise HTTPException(500, "This deployment hasn't configured Apple in-app purchases")

    payload = None
    for environment in (AppleEnvironment.PRODUCTION, AppleEnvironment.SANDBOX):
        try:
            payload = _apple_iap_verifier(environment).verify_and_decode_notification(body.signedPayload)
            break
        except VerificationException:
            continue
    if payload is None:
        raise HTTPException(400, "Couldn't verify notification signature")

    data = payload.data
    if not data or not data.signedTransactionInfo or not data.status:
        return {"ok": True}  # 摘要类/不带交易状态的通知，没什么好同步的

    txn_environment = data.environment or AppleEnvironment.PRODUCTION
    txn_payload = _apple_iap_verifier(txn_environment).verify_and_decode_signed_transaction(data.signedTransactionInfo)
    if not txn_payload.originalTransactionId:
        return {"ok": True}

    expires_at = (
        datetime.fromtimestamp(txn_payload.expiresDate / 1000, tz=timezone.utc) if txn_payload.expiresDate else None
    )
    status = _map_apple_status(data.status)
    await db_update_entitlement_by_original_transaction(
        original_transaction_id=txn_payload.originalTransactionId,
        latest_transaction_id=txn_payload.transactionId,
        status=status,
        expires_at=expires_at,
    )
    _audit("iap_notification", original_transaction_id=txn_payload.originalTransactionId, status=status)
    return {"ok": True}


# ---------- 文档管理(粘贴文本 / 网址导入 / PDF·DOCX 上传，最终都存成统一的文字文档) ----------

# 学习语言自动检测：只按 Unicode 字符区间做粗略判断，不依赖任何第三方语言检测库。
# 对日语/韩语/中文/俄语/阿拉伯语/泰语这些"文字系统本身就不一样"的语言，字符区间足够准确；
# 拉丁字母语系(英/法/西/德/意/葡...)彼此没法靠字符区分，统一先猜成英语，
# 用户在添加文章的时候可以在下拉框里手动改成正确的语言。
_SCRIPT_RANGES = [
    ("ja", re.compile(r"[぀-ヿ]")),  # 平假名/片假名，只要出现就几乎能确定是日语
    ("ko", re.compile(r"[가-힣]")),  # 谚文
    ("zh", re.compile(r"[一-鿿]")),  # CJK 统一表意文字(没有假名的情况下判定为中文)
    ("ru", re.compile(r"[Ѐ-ӿ]")),  # 西里尔字母
    ("ar", re.compile(r"[؀-ۿ]")),  # 阿拉伯字母
    ("th", re.compile(r"[฀-๿]")),  # 泰文
]


def detect_learning_language(text: str) -> str:
    sample = text[:2000]
    for lang, pattern in _SCRIPT_RANGES:
        if pattern.search(sample):
            return lang
    return "en"


# pdfplumber 自带的 page.extract_text() 判断"两个字符间要不要插空格"用的是固定阈值
# (x_tolerance 默认 3pt)，双栏论文常见的 8-10pt 小字号下，正常词间距往往就只有
# 1.5-2pt，比这个固定阈值还小，于是大量单词被直接拼在一起、读不出空格。
# 这里改成按当前字符字号的比例算阈值(实测同一份文档里，同词内相邻字符间距基本是
# 0，词与词之间大约是字号的 0.2 倍左右)，取 0.15 留出安全余量，能可靠区分"词内
# 字符"和"词与词之间"，不受字号大小影响。
_PDF_WORD_GAP_RATIO = 0.15
# 双栏排版另一个问题是 pdfplumber 按整页宽度从左到右、从上到下读字符，同一行高度上
# 左右两栏的文字会被交替拼在一起(比如左栏第一行紧跟着右栏第一行)，读出来的顺序完全
# 是乱的。下面先检测页面中间有没有一条贯穿大半页高、几乎没有文字经过的竖直空白带
# (栏间距)，有的话就分左右两栏分别按顺序提取，没有就当单栏处理。


def _pdf_cluster_lines(chars, y_tolerance=3):
    if not chars:
        return []
    chars = sorted(chars, key=lambda c: (c["top"], c["x0"]))
    lines = []
    current_line = [chars[0]]
    current_top = chars[0]["top"]
    for ch in chars[1:]:
        if abs(ch["top"] - current_top) <= y_tolerance:
            current_line.append(ch)
            current_top = (current_top + ch["top"]) / 2
        else:
            lines.append(sorted(current_line, key=lambda c: c["x0"]))
            current_line = [ch]
            current_top = ch["top"]
    lines.append(sorted(current_line, key=lambda c: c["x0"]))
    return lines


def _pdf_line_to_text(line_chars, gap_ratio=_PDF_WORD_GAP_RATIO):
    if not line_chars:
        return ""
    parts = [line_chars[0]["text"]]
    for prev, cur in zip(line_chars, line_chars[1:]):
        if cur["text"].isspace() or prev["text"].isspace():
            parts.append(cur["text"])
            continue
        gap = cur["x0"] - prev["x1"]
        size = cur.get("size") or prev.get("size") or 10
        if gap > size * gap_ratio:
            parts.append(" ")
        parts.append(cur["text"])
    return "".join(parts)


def _pdf_lines_to_text(chars, y_tolerance=3, gap_ratio=_PDF_WORD_GAP_RATIO):
    lines = _pdf_cluster_lines(chars, y_tolerance=y_tolerance)
    return "\n".join(_pdf_line_to_text(line, gap_ratio=gap_ratio) for line in lines)


def _pdf_find_column_gutter(chars, page_width, search_lo=0.28, search_hi=0.72, bucket=1.0, min_gap_width=6):
    """在页面横向 28%-72% 范围内找一条贯穿的空白带，当作双栏的分栏线。
    范围特意避开页面最左/最右，防止把普通的左右页边距误判成栏间距。"""
    if not chars:
        return None
    n_buckets = int(page_width / bucket) + 1
    covered = [False] * n_buckets

    def mark(x0, x1):
        lo = max(0, int(x0 / bucket))
        hi = min(n_buckets - 1, int(x1 / bucket))
        for i in range(lo, hi + 1):
            covered[i] = True

    for c in chars:
        mark(c["x0"], c["x1"])

    lo_bucket = int(page_width * search_lo / bucket)
    hi_bucket = int(page_width * search_hi / bucket)

    best_start, best_len = None, 0
    run_start = None
    for i in range(lo_bucket, hi_bucket + 1):
        if not covered[i]:
            if run_start is None:
                run_start = i
        else:
            if run_start is not None:
                run_len = i - run_start
                if run_len > best_len:
                    best_len, best_start = run_len, run_start
                run_start = None
    if run_start is not None:
        run_len = hi_bucket + 1 - run_start
        if run_len > best_len:
            best_len, best_start = run_len, run_start

    if best_start is None or best_len * bucket < min_gap_width:
        return None
    return (best_start + best_len / 2) * bucket


def _extract_pdf_page_text(page) -> str:
    chars = page.chars
    if not chars:
        return ""
    gutter = _pdf_find_column_gutter(chars, page.width)
    if gutter is None:
        return _pdf_lines_to_text(chars)
    left = [c for c in chars if c["x1"] <= gutter]
    right = [c for c in chars if c["x0"] >= gutter]
    # 极少数字符可能正好压在分栏线上(比如跨栏的图/表标题)，归到左栏，不丢字
    stray = [c for c in chars if c not in left and c not in right]
    left += stray
    return _pdf_lines_to_text(left) + "\n\n" + _pdf_lines_to_text(right)


def extract_pdf_text(file_bytes: bytes) -> str:
    with pdfplumber.open(io.BytesIO(file_bytes)) as pdf:
        pages = [_extract_pdf_page_text(page) for page in pdf.pages]
    return "\n\n".join(p.strip() for p in pages if p.strip())


def extract_docx_text(file_bytes: bytes) -> str:
    doc = DocxDocument(io.BytesIO(file_bytes))
    paragraphs = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
    return "\n".join(paragraphs)


@app.post("/api/upload")
async def upload_document(
    file: UploadFile = File(...),
    learning_language: str = Form(""),
    user: dict = Depends(get_current_user),
):
    ext = Path(file.filename).suffix.lower()
    if ext not in (".pdf", ".docx"):
        raise HTTPException(400, "Only PDF or DOCX files are supported")

    file_bytes = await file.read()
    try:
        if ext == ".pdf":
            content = await asyncio.to_thread(extract_pdf_text, file_bytes)
        else:
            content = await asyncio.to_thread(extract_docx_text, file_bytes)
    except Exception as e:
        raise HTTPException(400, f"Failed to parse the file: {e}")

    if not content.strip():
        raise HTTPException(400, "Couldn't extract any text from this file — it might be a scanned PDF (image-only, no text layer)")

    doc_id = uuid.uuid4().hex[:12]
    record = {
        "id": doc_id,
        "user_id": user["id"],
        "filename": Path(file.filename).stem,
        "type": "text",
        "content": content,
        "learning_language": learning_language.strip() or detect_learning_language(content),
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
    }
    await db_create_document(record)
    return record


class PasteRequest(BaseModel):
    title: str = ""
    content: str
    learning_language: str = ""


@app.post("/api/paste")
async def paste_document(req: PasteRequest, user: dict = Depends(get_current_user)):
    if not req.content.strip():
        raise HTTPException(400, "Article content can't be empty")

    doc_id = uuid.uuid4().hex[:12]
    record = {
        "id": doc_id,
        "user_id": user["id"],
        "filename": req.title.strip() or f"Pasted article-{doc_id}",
        "type": "text",
        "content": req.content,
        "learning_language": req.learning_language.strip() or detect_learning_language(req.content),
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
    }
    await db_create_document(record)
    return record


class UrlFetchRequest(BaseModel):
    url: str
    learning_language: str = ""


@app.post("/api/fetch-url")
@limiter.limit("20/day")
async def fetch_url_document(request: Request, req: UrlFetchRequest, user: dict = Depends(get_current_user)):
    url = req.url.strip()
    if not url.startswith("http://") and not url.startswith("https://"):
        raise HTTPException(400, "Invalid URL format — it needs to start with http:// or https://")

    if not await _is_fetch_allowed(url):
        raise HTTPException(
            403,
            "This site's robots.txt doesn't allow automatic fetching — try opening the source article and copying the text instead",
        )

    downloaded = await asyncio.to_thread(trafilatura.fetch_url, url)
    if not downloaded:
        raise HTTPException(400, "Couldn't open this URL — check that it's correct, or the site may be blocking access")

    extracted = await asyncio.to_thread(
        trafilatura.extract,
        downloaded,
        include_comments=False,
        include_tables=False,
        favor_precision=True,
        with_metadata=True,
        output_format="json",
    )
    if not extracted:
        raise HTTPException(400, "Fetched the page but couldn't extract the article body — this may not be an article page")

    data = json.loads(extracted)
    title = (data.get("title") or "").strip() or url
    content = (data.get("text") or "").strip()
    if not content:
        raise HTTPException(400, "No article content was extracted")

    doc_id = uuid.uuid4().hex[:12]
    record = {
        "id": doc_id,
        "user_id": user["id"],
        "filename": title,
        "type": "text",
        "content": content,
        "source_url": url,
        "learning_language": req.learning_language.strip() or detect_learning_language(content),
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
    }
    await db_create_document(record)
    return record


@app.get("/api/documents")
async def list_documents(user: dict = Depends(get_current_user)):
    return await db_list_documents(user["id"])


class RenameDocumentRequest(BaseModel):
    filename: str


@app.patch("/api/documents/{doc_id}")
async def rename_document(doc_id: str, req: RenameDocumentRequest, user: dict = Depends(get_current_user)):
    new_name = " ".join(req.filename.split())
    if not new_name:
        raise HTTPException(400, "Article title can't be empty")
    if len(new_name) > 200:
        raise HTTPException(400, "Article title is too long (200 characters max)")
    target = await db_get_document(doc_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Article not found")
    old_name = target.get("filename") or ""
    if new_name != old_name:
        await db_rename_document(user["id"], doc_id, old_name, new_name)
    return await db_get_document(doc_id)


@app.delete("/api/documents/{doc_id}")
async def delete_document(doc_id: str, user: dict = Depends(get_current_user)):
    target = await db_get_document(doc_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Article not found")
    await db_delete_document(doc_id)
    # 生词/句子笔记是按文章标题(source_doc)关联的，不是按这篇文章的 id，
    # 删文章不会跟着删掉已经存的生词——跟本地删生词不会删 Sheet 里对应行是同一个道理，
    # 避免"删错一下就连带丢数据"。
    return {"ok": True}


@app.get("/api/coverage/{doc_id}")
async def get_coverage(doc_id: str, user: dict = Depends(get_current_user)):
    """中/日/韩文章的生词覆盖率——拉丁字母语言前端自己算，不用调这个接口。"""
    doc = await db_get_document(doc_id)
    if not doc or doc.get("user_id") != user["id"]:
        raise HTTPException(404, "Article not found")
    lang = doc.get("learning_language", "en")
    tokenizer = COVERAGE_TOKENIZERS.get(lang)
    if not tokenizer:
        raise HTTPException(400, f"Coverage stats aren't supported for this language: {lang}")

    vocab_rows = await db_list_vocab(user["id"])
    known_words = {v["word"].strip().lower() for v in vocab_rows if v.get("word") and v.get("learning_language") == lang}

    paragraphs = [p.strip() for p in re.split(r"\n+", doc.get("content") or "") if p.strip()]
    total_tokens = 0
    known_tokens = 0
    for p in paragraphs:
        for token in tokenizer(p):
            total_tokens += 1
            if token.strip().lower() in known_words:
                known_tokens += 1

    coverage_pct = round(known_tokens / total_tokens * 100) if total_tokens else 0
    return {"total_tokens": total_tokens, "known_tokens": known_tokens, "coverage_pct": coverage_pct}


# ---------- 界面语言 / AI 讲解语言 / 学习语言 ----------
# ui_language：界面文案用哪种语言，目前只开放中/英两个选项。
# explain_language：AI 讲解输出用哪种语言，'auto' 表示跟随 ui_language 实时计算，
# 用户也可以手动固定成某一种，不受界面语言变化影响。
# learning_language：某一篇文章/某一条生词笔记正在学习的目标语言，开放式的，不是只有中英两个选项。
UI_LANGUAGES = ["zh", "en", "ko"]
EXPLAIN_LANGUAGE_CHOICES = ["auto", "zh", "en"]

LANGUAGE_LABELS = {
    "zh": "中文", "en": "英文", "ja": "日语", "ko": "韩语", "fr": "法语",
    "es": "西班牙语", "de": "德语", "it": "意大利语", "pt": "葡萄牙语",
    "ru": "俄语", "ar": "阿拉伯语", "th": "泰语",
}


def resolve_explain_language(user: dict) -> str:
    explain = user.get("explain_language", "auto")
    if explain == "auto":
        return user.get("ui_language", "en")
    return explain


# ---------- AI 调用(多服务商：DeepSeek / OpenAI / Claude / Gemini，用各自用户自己填的 key) ----------

# 各家 API 会定期弃用旧模型名(2026 年上半年 deepseek-chat / claude-3.5-haiku / gemini-1.5-flash /
# gpt-4o-mini 都先后失效过)，报 "不支持的模型名 / model not found" 这类错就是这里过期了，
# 更新成各家当前的轻量档模型即可。Gemini 用官方的 -latest 别名自动跟随最新版，不用手动追。
PROVIDER_CONFIG = {
    "deepseek": {"label": "DeepSeek", "kind": "openai", "url": "https://api.deepseek.com/chat/completions", "model": "deepseek-v4-flash"},
    "openai": {"label": "OpenAI", "kind": "openai", "url": "https://api.openai.com/v1/chat/completions", "model": "gpt-5-mini"},
    "claude": {"label": "Claude (Anthropic)", "kind": "claude", "model": "claude-haiku-4-5-20251001"},
    "gemini": {"label": "Gemini (Google)", "kind": "gemini", "model": "gemini-flash-latest"},
}

# 每百万 token 的价格(美元)，按写这段代码时各家官网公布的价格粗略估算，仅供参考——
# 实际计费以服务商账单为准，价格会变，这里不会自动跟着更新。
PROVIDER_PRICING = {
    "deepseek": {"input": 0.14, "output": 0.28},
    "openai": {"input": 0.25, "output": 2.00},
    "claude": {"input": 1.00, "output": 5.00},
    "gemini": {"input": 0.30, "output": 2.50},
}


async def record_api_call(user_id: str, provider: str = "", input_tokens: int = 0, output_tokens: int = 0) -> float:
    month_key = datetime.now().strftime("%Y-%m")
    rates = PROVIDER_PRICING.get(provider)
    cost = 0.0
    if rates:
        cost = (input_tokens / 1_000_000) * rates["input"] + (output_tokens / 1_000_000) * rates["output"]
    await db_record_api_call(user_id, month_key, cost)
    return cost


@app.get("/api/usage")
async def get_usage(user: dict = Depends(get_current_user)):
    month_key = datetime.now().strftime("%Y-%m")
    month_usage = await db_get_usage(user["id"], month_key)
    # 顶栏要显示"今天还剩几次"——只有真正在用每日免费额度的账号才有这个概念：自己填了 key 的、
    # 审核白名单账号、Pro 订阅都不受每日次数限制，daily_limit 返回 None，前端退回显示本月次数。
    provider = user.get("ai_provider", "deepseek")
    on_daily_quota = (
        bool(HOUSE_AI_API_KEY)
        and not user.get("ai_api_keys", {}).get(provider, "")
        and not _is_review_account(user)
        and not await db_has_active_entitlement(user["id"])
    )
    return {
        "month": month_key,
        "count": month_usage.get("calls", 0),
        "cost_usd": round(month_usage.get("cost_usd", 0.0), 4),
        "daily_limit": HOUSE_FREE_CALLS_PER_DAY if on_daily_quota else None,
        "daily_used": _house_calls_used_today(user) if on_daily_quota else None,
    }


@app.get("/api/stats")
async def get_stats(user: dict = Depends(get_current_user)):
    today = datetime.now(timezone.utc).date()
    activity_dates = set(await db_get_activity_dates(user["id"]))
    streak_days = compute_streak_days(activity_dates, today)
    week_active_days = len([d for d in activity_dates if d > today - timedelta(days=7)])
    last_7_days = [
        {"date": (today - timedelta(days=i)).isoformat(), "active": (today - timedelta(days=i)) in activity_dates}
        for i in range(6, -1, -1)
    ]
    by_date = await db_get_review_mark_daily_counts(user["id"], days=14)
    accuracy_trend = []
    for i in range(13, -1, -1):
        d = today - timedelta(days=i)
        counts = by_date.get(d, {"know_count": 0, "dont_know_count": 0})
        total = counts["know_count"] + counts["dont_know_count"]
        accuracy_trend.append({
            "date": d.isoformat(),
            "know_count": counts["know_count"],
            "dont_know_count": counts["dont_know_count"],
            "pct": round(counts["know_count"] / total * 100) if total > 0 else None,
        })
    return {
        "vocab_count": await db_count_vocab(user["id"]),
        "document_count": await db_count_documents(user["id"]),
        "streak_days": streak_days,
        "week_active_days": week_active_days,
        "last_7_days": last_7_days,
        "accuracy_trend": accuracy_trend,
    }


@app.get("/api/admin/stats")
async def get_admin_stats(user: dict = Depends(get_current_user)):
    if not user.get("is_owner"):
        raise HTTPException(403, "Owner access only")
    today = datetime.now(timezone.utc).date()
    signups = await db_get_signups_by_day(days=14)
    actives = await db_get_active_users_by_day(days=14)
    signups_by_day = [
        {"date": (today - timedelta(days=i)).isoformat(), "count": signups.get(today - timedelta(days=i), 0)}
        for i in range(13, -1, -1)
    ]
    active_users_by_day = [
        {"date": (today - timedelta(days=i)).isoformat(), "count": actives.get(today - timedelta(days=i), 0)}
        for i in range(13, -1, -1)
    ]
    return {
        "total_users": await db_count_users(),
        "total_documents": await pool_count_all("documents"),
        "total_vocab": await pool_count_all("vocab"),
        "total_waitlist_signups": await pool_count_all("waitlist_signups"),
        "signups_by_day": signups_by_day,
        "active_users_by_day": active_users_by_day,
    }


class WaitlistJoinRequest(BaseModel):
    email: str


@app.get("/api/waitlist")
async def get_waitlist_status(user: dict = Depends(get_current_user)):
    record = await db_get_waitlist_signup(user["id"])
    return {
        "joined": record is not None,
        "email": record["email"] if record else "",
        "support_link": STRIPE_SUPPORT_LINK_URL,
    }


@app.post("/api/waitlist")
async def join_waitlist(req: WaitlistJoinRequest, user: dict = Depends(get_current_user)):
    email = req.email.strip()
    if not email or "@" not in email:
        raise HTTPException(400, "Please enter a valid email address")
    await db_upsert_waitlist_signup(user["id"], email)
    _audit("waitlist_join", user_id=user["id"])
    return {"ok": True}


# 大多数调用只要一小段回复；雅思小测一次出 10 道题带解析，输出长得多，所以单独放宽上限和超时
AI_TIMEOUT = 30
AI_LONG_TIMEOUT = 120
AI_MAX_TOKENS = 1024
AI_LONG_MAX_TOKENS = 6000


async def _call_openai_compatible(url: str, model: str, api_key: str, prompt: str, json_mode: bool,
                                  long_output: bool = False):
    payload = {"model": model, "messages": [{"role": "user", "content": prompt}], "temperature": 0.3}
    if json_mode:
        payload["response_format"] = {"type": "json_object"}
    async with httpx.AsyncClient(timeout=AI_LONG_TIMEOUT if long_output else AI_TIMEOUT) as client:
        resp = await client.post(url, headers={"Authorization": f"Bearer {api_key}"}, json=payload)
    if resp.status_code != 200:
        raise HTTPException(502, f"AI request failed: {resp.text}")
    try:
        data = resp.json()
        usage = data.get("usage", {})
        return data["choices"][0]["message"]["content"], usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0)
    except (json.JSONDecodeError, KeyError, IndexError):
        raise HTTPException(502, f"Unexpected AI response format: {resp.text}")


async def _call_claude(api_key: str, prompt: str, json_mode: bool, long_output: bool = False):
    async with httpx.AsyncClient(timeout=AI_LONG_TIMEOUT if long_output else AI_TIMEOUT) as client:
        resp = await client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json={
                "model": PROVIDER_CONFIG["claude"]["model"],
                "max_tokens": AI_LONG_MAX_TOKENS if long_output else AI_MAX_TOKENS,
                "messages": [{"role": "user", "content": prompt}],
            },
        )
    if resp.status_code != 200:
        raise HTTPException(502, f"AI request failed (Claude): {resp.text}")
    data = resp.json()
    usage = data.get("usage", {})
    try:
        return data["content"][0]["text"], usage.get("input_tokens", 0), usage.get("output_tokens", 0)
    except (KeyError, IndexError):
        raise HTTPException(502, f"Unexpected Claude response format: {data}")


async def _call_gemini(api_key: str, prompt: str, json_mode: bool, long_output: bool = False):
    model = PROVIDER_CONFIG["gemini"]["model"]
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
    async with httpx.AsyncClient(timeout=AI_LONG_TIMEOUT if long_output else AI_TIMEOUT) as client:
        resp = await client.post(url, json={"contents": [{"parts": [{"text": prompt}]}]})
    if resp.status_code != 200:
        raise HTTPException(502, f"AI request failed (Gemini): {resp.text}")
    data = resp.json()
    usage = data.get("usageMetadata", {})
    try:
        text = data["candidates"][0]["content"]["parts"][0]["text"]
        return text, usage.get("promptTokenCount", 0), usage.get("candidatesTokenCount", 0)
    except (KeyError, IndexError):
        raise HTTPException(502, f"Unexpected Gemini response format: {data}")


async def call_ai(prompt: str, provider: str, api_key: str, user_id: str, json_mode: bool = False,
                   relay_base_url: str = "", relay_model: str = "", long_output: bool = False):
    """返回 (回复文本, 这次调用的估算花费 usd)。relay_base_url/relay_model 只在用户自己配置了 key 时
    生效，绝不能用在公共体验 key 上，否则用户能把站长的 key 通过自己指定的中转地址偷偷转发出去。
    配了中转地址后，四个服务商统一走 OpenAI 兼容接口转发——绝大多数"中转站"不管实际代理的
    是哪家模型，对外都是暴露一个统一的 OpenAI 兼容接口，所以这么处理兼容性最好；没配中转
    地址时，Claude/Gemini 仍然各自走官方原生接口(格式跟 OpenAI 完全不同，没法直接对调)。
    relay_model：不同中转站给同一个服务商用的模型名可能跟官方不一样，配了就用这个名字
    覆盖默认值，没配就还是用 PROVIDER_CONFIG 里的官方模型名。"""
    if not api_key:
        raise HTTPException(400, "No AI API key configured yet — add one in Settings")
    cfg = PROVIDER_CONFIG.get(provider)
    if not cfg:
        raise HTTPException(400, f"Unsupported AI provider: {provider}")

    if relay_base_url:
        url = f"{relay_base_url.rstrip('/')}/chat/completions"
        model = relay_model.strip() or cfg["model"]
        text, in_tok, out_tok = await _call_openai_compatible(url, model, api_key, prompt, json_mode, long_output)
    elif cfg["kind"] == "openai":
        text, in_tok, out_tok = await _call_openai_compatible(cfg["url"], cfg["model"], api_key, prompt, json_mode, long_output)
    elif cfg["kind"] == "claude":
        text, in_tok, out_tok = await _call_claude(api_key, prompt, json_mode, long_output)
    elif cfg["kind"] == "gemini":
        text, in_tok, out_tok = await _call_gemini(api_key, prompt, json_mode, long_output)
    else:
        raise HTTPException(500, "AI provider misconfigured")

    cost = await record_api_call(user_id, provider, in_tok, out_tok)
    return text, cost


async def resolve_ai_credentials(user: dict):
    """决定这次调用实际用谁的 key：优先用用户自己配置的；没配的话，iOS Pro 订阅用户
    直接用站长的公共 key(不受额度/预算限制)；否则看公共体验额度(账户没用满 10 次、
    当月公共预算没超)，够的话也用站长的公共 key。
    返回 (provider, api_key, house_reason, blocked_reason)。house_reason 是 None(用的是
    用户自己的 key) / "trial"(公共体验额度) / "pro"(iOS Pro 订阅)。api_key 为空时，
    blocked_reason 是 "no_key" / "user_limit" / "global_budget" 之一，方便上层给出准确的提示。"""
    provider = user.get("ai_provider", "deepseek")
    own_key = user.get("ai_api_keys", {}).get(provider, "")
    if own_key:
        return provider, own_key, None, None

    if not HOUSE_AI_API_KEY:
        return provider, "", None, "no_key"

    if _is_review_account(user) or await db_has_active_entitlement(user["id"]):
        return HOUSE_AI_PROVIDER, HOUSE_AI_API_KEY, "pro", None

    if _house_calls_used_today(user) >= HOUSE_FREE_CALLS_PER_DAY:
        return provider, "", None, "user_limit"

    month_key = datetime.now().strftime("%Y-%m")
    house_usage = await db_get_house_usage(month_key)
    if house_usage["cost_usd"] >= HOUSE_MONTHLY_BUDGET_USD:
        return provider, "", None, "global_budget"

    return HOUSE_AI_PROVIDER, HOUSE_AI_API_KEY, "trial", None


async def call_ai_for_user(prompt: str, user: dict, json_mode: bool = False, long_output: bool = False) -> str:
    provider, api_key, house_reason, blocked_reason = await resolve_ai_credentials(user)
    if not api_key:
        # iOS 原生壳上不能提"去填自己的 AI key"——这等于引导用户直接付钱给第三方 AI 服务商
        # 换取 App 内继续可用的功能，绕开了 Apple 的 IAP 抽成，审核会按 3.1.1 判定违规
        # (实测踩过)。网页版不受这条审核规则约束，继续照常提示。
        is_ios = user.get("_platform") == "ios"
        lang = user.get("ui_language", "en")
        n = HOUSE_FREE_CALLS_PER_DAY
        # 这几条是用户最常看到的报错，前端直接原样弹出，所以按界面语言给出本地化文案
        msgs = {
            "user_limit_ios": {
                "en": f"You've used today's {n} free AI calls — they reset tomorrow",
                "zh": f"今天的 {n} 次免费 AI 额度已用完，明天会重置",
                "ko": f"오늘 무료 AI {n}회를 다 썼어요. 내일 다시 채워져요",
            },
            "user_limit": {
                "en": f"You've used today's {n} free AI calls — they reset tomorrow, or add your own AI key in Settings to keep going",
                "zh": f"今天的 {n} 次免费 AI 额度已用完，明天会重置；想现在继续用，可以在设置里填自己的 AI key",
                "ko": f"오늘 무료 AI {n}회를 다 썼어요. 내일 다시 채워지고, 지금 더 쓰려면 설정에서 본인 AI 키를 등록할 수 있어요",
            },
            "global_budget_ios": {
                "en": "The free AI allowance for this month has run out — it resets next month",
                "zh": "本月的免费 AI 额度已经用完，下个月会恢复",
                "ko": "이번 달 무료 AI 이용량이 모두 소진됐어요. 다음 달에 다시 채워져요",
            },
            "global_budget": {
                "en": "The free AI allowance for this month has run out — add your own AI key in Settings to keep going",
                "zh": "本月的免费 AI 额度已经用完，可以在设置里填自己的 AI key 继续使用",
                "ko": "이번 달 무료 AI 이용량이 모두 소진됐어요. 설정에서 본인 AI 키를 등록하면 계속 쓸 수 있어요",
            },
            "no_key_ios": {
                "en": "AI features aren't available on this account yet",
                "zh": "这个账号暂时无法使用 AI 功能",
                "ko": "이 계정에서는 아직 AI 기능을 쓸 수 없어요",
            },
            "no_key": {
                "en": "No AI API key configured yet — add one in Settings",
                "zh": "还没有配置 AI API key，请在设置里填写",
                "ko": "아직 AI API 키가 없어요. 설정에서 등록해 주세요",
            },
        }
        reason = blocked_reason if blocked_reason in ("user_limit", "global_budget") else "no_key"
        variants = msgs[reason + "_ios"] if is_ios else msgs[reason]
        raise HTTPException(400, variants.get(lang, variants["en"]))

    relay_base_url = "" if house_reason else (user.get("ai_relay_base_url") or "")
    relay_model = "" if house_reason else (user.get("ai_relay_model") or "")
    text, cost = await call_ai(
        prompt, provider, api_key, user["id"], json_mode=json_mode,
        relay_base_url=relay_base_url, relay_model=relay_model, long_output=long_output,
    )

    if house_reason == "trial":
        today_key = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        await db_increment_house_calls_used(user["id"], today_key)
        month_key = datetime.now().strftime("%Y-%m")
        await db_record_house_usage(month_key, cost)
    # house_reason == "pro"：Pro 订阅用户走站长 key，但不计入体验额度/体验月度预算——
    # 这两个是为免费试用设计的，不该被付费订阅的用量占用。

    return text


def build_word_prompt(word: str, context: str, learning_language: str, explain_language: str) -> str:
    # "原形识别 + 其他形态展示"这块由小红书用户燃點IGNITE提议：用户划中非原形的词
    # (比如过去式)时,希望能看到词典意义上的原形,收藏时也直接存原形。
    learn_label = LANGUAGE_LABELS.get(learning_language, learning_language)
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)
    return (
        f"你是一个{learn_label}学习助手。用户正在学习{learn_label}，阅读材料时选中了下面这个词，正在积累生词。\n"
        f"单词/词语：{word}\n"
        f"该词所在的例句：{context or '（无）'}\n\n"
        f"请结合例句的语境，以 JSON 格式返回，包含以下字段，不要输出任何多余文字：\n"
        f'{{"meaning": "这个词在该语境下的准确释义，必须用{explain_label}书写(不要用中文，除非{explain_label}就是中文)，简洁，不超过15个字/词", '
        f'"ipa": "这个词的注音标记(比如{learn_label}有对应的音标/拼音/罗马音等系统就给出，不带斜杠符号；如果这门语言没有这类概念就留空字符串)", '
        f'"pos": "词性缩写，如 n. / v. / adj. / adv. / prep. 等；如果这门语言没有对应概念就留空字符串", '
        f'"lemma": "这个词的词典基本形式/原形(比如所选是动词过去式就给动词原形，所选是名词复数就给单数形式；如果所选本身已经是基本形式，就原样返回这个词本身；用原语言书写，不要翻译；如果{learn_label}没有"基本形式"这种概念，就返回这个词本身)", '
        f'"other_forms": "这个词其他常见形态变化的简短说明(比如动词的过去式/过去分词、名词的复数、形容词的比较级/最高级等)。形态名称(如"过去式")必须用{explain_label}书写，词形本身保持{learn_label}原文，多个形态之间用逗号分隔；如果{learn_label}没有这类词形变化概念，或者这个词没有值得一提的特殊形态，就返回空字符串"}}'
    )


def build_passage_prompt(text: str, learning_language: str, explain_language: str) -> str:
    learn_label = LANGUAGE_LABELS.get(learning_language, learning_language)
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)
    return (
        f"你是一个{learn_label}学习助手。用户正在学习{learn_label}，阅读材料时选中了下面这句话，觉得理解起来有难度。\n"
        f"选中内容：{text}\n\n"
        f"请用简洁的{explain_label}回答，包含：\n"
        "1) 这句话的整体意思\n"
        "2) 语法结构拆解或值得注意的表达方式（如果有难点的话）\n"
        "直接给出结果，不要客套话，不要重复原文。"
    )


class AnalyzeRequest(BaseModel):
    text: str
    context: str = ""
    mode: str  # "word" | "passage"
    learning_language: str = "en"


class AnalyzeResponse(BaseModel):
    mode: str
    explanation: str = ""
    chinese_meaning: Optional[str] = None
    ipa: Optional[str] = None
    pos: Optional[str] = None
    lemma: Optional[str] = None
    other_forms: Optional[str] = None


@app.post("/api/analyze", response_model=AnalyzeResponse)
@limiter.limit("30/minute")
async def analyze_selection(request: Request, req: AnalyzeRequest, user: dict = Depends(get_current_user)):
    explain_language = resolve_explain_language(user)
    if req.mode == "word":
        prompt = build_word_prompt(req.text, req.context, req.learning_language, explain_language)
        raw = await call_ai_for_user(prompt, user, json_mode=True)
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {}
        return AnalyzeResponse(
            mode="word",
            # prompt 里用中性的 "meaning" 字段名——叫 "chinese_meaning" 时模型会被字段名带偏，
            # 讲解语言是英文/韩文也经常返回中文释义；对外接口和数据库字段名保持不变。
            chinese_meaning=parsed.get("meaning") or parsed.get("chinese_meaning", ""),
            ipa=parsed.get("ipa", ""),
            pos=parsed.get("pos", ""),
            lemma=parsed.get("lemma", ""),
            other_forms=parsed.get("other_forms", ""),
        )

    prompt = build_passage_prompt(req.text, req.learning_language, explain_language)
    explanation = await call_ai_for_user(prompt, user)
    return AnalyzeResponse(mode="passage", explanation=explanation)


# ---------- 渐进沉浸阅读模式(把母语文章里挑一些实义词换成目标学习语言) ----------
#
# 按文章的母语(source_language，由后端从文章内容自动检测——不能用文档的 learning_language，
# 那是"这篇文章在学什么语言"，跟"文章本身是什么语言写的"是两回事)
# 分发到不同的分词实现，每个实现的输出形状必须一致：给一段文本，返回一份"实义候选词"字符串列表
# (按出现顺序去重)。这份候选词表有两个用途：(1) 驱动替换比例的斜坡计算；(2) 约束 AI 只能从
# 候选词里选词替换——AI 返回结果后会逐个校验 original_word 是否在对应段落的候选集合里，不在就丢弃。
# 所以"不替换虚词/不替换专有名词/不替换数字"这条规则是在这一层本地强制生效的，不依赖 AI 听话。
#
# 新增一种母语的支持，只需要写一个同接口的 tokenize_xx() 函数，在 IMMERSION_TOKENIZERS 里加一行，
# 不用改这段代码之外的任何替换/插入逻辑。未登记的语言默认退化到英语规则分词。

# jieba 词性标注里，这几个前缀算"实义内容词"(名词/动词/形容词/副词及其派生形式如 vn/an/ad)，
# 才有资格被替换；介词/连词/代词/助词等虚词天然不在这几个前缀里，不用额外排除。
_ZH_CONTENT_POS_PREFIXES = ("n", "v", "a", "d")
# 默认排除专有名词(nr人名/ns地名/nt机构名/nz其它专名)和数字类(m数字/q量词)。
_ZH_EXCLUDED_POS = {"nr", "ns", "nt", "nz", "m", "q"}
# 这几个是语素/成分标记，不是完整的词，不适合单独替换。
_ZH_NON_WORD_POS = {"ng", "vg", "ag", "dg"}


def tokenize_zh(paragraph: str, exclude_proper_nouns: bool) -> list:
    """中文：jieba 分词 + 词性标注筛实义词。"""
    seen = set()
    candidates = []
    for word, flag in pseg.cut(paragraph):
        word = word.strip()
        if not word or word in seen or flag in _ZH_NON_WORD_POS:
            continue
        if exclude_proper_nouns and flag in _ZH_EXCLUDED_POS:
            continue
        if flag.startswith(_ZH_CONTENT_POS_PREFIXES):
            seen.add(word)
            candidates.append(word)
    return candidates


# 英语天然靠空格分词，不需要引入 spaCy/NLTK 这类分词库：按单词字符切 token，用一份静态虚词表
# 排除冠词/介词/连词/代词/助动词等功能词；数字天然不在字母正则里，不用额外处理；
# "排除专有名词"退化成"首字母大写且不是段首第一个词"的启发式，不完美但足够用于这个辅助功能。
_EN_WORD_RE = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?")
_EN_STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "if", "then", "than", "so", "because", "as", "of", "in",
    "on", "at", "by", "for", "with", "about", "against", "between", "into", "through", "during",
    "before", "after", "above", "below", "to", "from", "up", "down", "out", "off", "over", "under",
    "again", "further", "once", "here", "there", "when", "where", "why", "how", "all", "any", "both",
    "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same",
    "i", "me", "my", "myself", "we", "our", "ours", "ourselves", "you", "your", "yours", "yourself",
    "yourselves", "he", "him", "his", "himself", "she", "her", "hers", "herself", "it", "its",
    "itself", "they", "them", "their", "theirs", "themselves", "what", "which", "who", "whom",
    "this", "that", "these", "those", "am", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "having", "do", "does", "did", "doing", "will", "would", "shall", "should",
    "can", "could", "may", "might", "must", "ought", "very", "just", "also", "too",
}


def tokenize_en(paragraph: str, exclude_proper_nouns: bool) -> list:
    """英语：规则分词，无需第三方分词库。"""
    seen = set()
    candidates = []
    for i, m in enumerate(_EN_WORD_RE.finditer(paragraph)):
        word = m.group(0)
        lower = word.lower()
        if len(word) < 2 or lower in seen or lower in _EN_STOPWORDS:
            continue
        if exclude_proper_nouns and word[0].isupper() and i > 0:
            continue
        seen.add(lower)
        candidates.append(word)
    return candidates


# 韩语：soynlp 是无监督统计分词，需要在真实语料上训练才能获得可靠的词边界，不适合对单个、
# 零散的段落即时分词，所以这里改用和英语同思路的规则实现——按谚文字符切出어절(eojeol)，
# 剥掉常见的助词/词尾后缀，再用一份停用词表过滤代词/指示词等功能词。韩语没有大小写信号，
# 无法像英语那样启发式识别专有名词，exclude_proper_nouns 对韩语暂不生效。
_KO_TOKEN_RE = re.compile(r"[가-힣]+")
_KO_PARTICLE_SUFFIXES = sorted([
    "에게서", "으로부터", "이라고", "이라도", "에서", "에게", "한테", "부터", "까지", "이나",
    "이며", "이랑", "만큼", "밖에", "처럼", "보다", "으로", "라고", "라도", "이", "가", "은",
    "는", "을", "를", "의", "에", "와", "과", "도", "만", "나", "며", "랑", "로", "조차", "마저",
], key=len, reverse=True)
_KO_STOPWORDS = {
    "그", "이", "저", "것", "수", "때", "등", "및", "또는", "그리고", "그러나", "하지만", "그런데",
    "즉", "따라서", "그래서", "때문", "대해", "대한", "통해", "위해", "의해", "나", "너", "우리",
    "저희", "당신", "여기", "거기", "저기", "어디", "언제", "무엇", "누구", "어떻게", "왜", "매우",
    "정말", "너무", "아주", "좀", "조금", "항상", "자주", "가끔", "모든", "여러", "각", "이런",
    "그런", "저런", "합니다", "있다", "없다", "하다",
}


def tokenize_ko(paragraph: str, exclude_proper_nouns: bool) -> list:
    """韩语：规则分词(어절 + 助词剥离)，不依赖 soynlp/KoNLPy。"""
    seen = set()
    candidates = []
    for m in _KO_TOKEN_RE.finditer(paragraph):
        stem = m.group(0)
        for suf in _KO_PARTICLE_SUFFIXES:
            if stem.endswith(suf) and len(stem) > len(suf):
                stem = stem[: -len(suf)]
                break
        if len(stem) < 2 or stem in seen or stem in _KO_STOPWORDS:
            continue
        seen.add(stem)
        candidates.append(stem)
    return candidates


# 日语：janome 是纯 Python 实现、自带小型词典，pip 装完即可用，不依赖 MeCab/Java，
# 词性标注格式形如 "名詞,固有名詞,人名,一般"，用逗号切开取大类/细类。
_JA_CONTENT_POS_MAJOR = ("名詞", "動詞", "形容詞", "副詞")
_JA_NON_WORD_POS_DETAIL = {"非自立", "接尾", "代名詞", "数"}
# サ変接続名詞(発展/投資等)+する/し 这种复合动词，janome 会把する/し单独切出来，标成"動詞,自立"，
# 但单个假名的し/い/き这类几乎都是这种被拆开的语法残片，不是有意义的独立词，直接按长度过滤掉。
_JA_HIRAGANA_RE = re.compile(r"^[ぁ-ん]+$")
_janome_tokenizer = None


def _get_janome_tokenizer() -> JanomeTokenizer:
    global _janome_tokenizer
    if _janome_tokenizer is None:
        _janome_tokenizer = JanomeTokenizer()
    return _janome_tokenizer


def tokenize_ja(paragraph: str, exclude_proper_nouns: bool) -> list:
    """日语：janome 分词 + 词性标注筛实义词。"""
    seen = set()
    candidates = []
    for token in _get_janome_tokenizer().tokenize(paragraph):
        word = token.surface.strip()
        if not word or word in seen:
            continue
        if len(word) == 1 and _JA_HIRAGANA_RE.match(word):
            continue
        pos_parts = token.part_of_speech.split(",")
        major = pos_parts[0]
        detail = pos_parts[1] if len(pos_parts) > 1 else ""
        if detail in _JA_NON_WORD_POS_DETAIL:
            continue
        if exclude_proper_nouns and detail == "固有名詞":
            continue
        if major.startswith(_JA_CONTENT_POS_MAJOR):
            seen.add(word)
            candidates.append(word)
    return candidates


# 母语语言 -> 分词器分发表，仿照 LANGUAGE_SOURCES 的"按语言 key 查配置"模式。
IMMERSION_TOKENIZERS = {
    "zh": {"tokenizer": "jieba"},
    "en": {"tokenizer": "en_rule"},
    "ko": {"tokenizer": "ko_rule"},
    "ja": {"tokenizer": "janome"},
}
_IMMERSION_TOKENIZER_FUNCS = {
    "jieba": tokenize_zh,
    "en_rule": tokenize_en,
    "ko_rule": tokenize_ko,
    "janome": tokenize_ja,
}

IMMERSION_PARAGRAPH_CHUNK_SIZE = 7  # 每次 AI 调用最多带几个段落，避免一篇文章打成几十次调用


def extract_immersion_candidates(paragraph: str, source_language: str, exclude_proper_nouns: bool) -> list:
    """给一段母语文本分词，挑出可以被替换的实义词，按出现顺序去重。按 source_language 分发到
    对应的分词实现；未登记的语言默认退化到英语规则分词。"""
    tokenizer_key = IMMERSION_TOKENIZERS.get(source_language, IMMERSION_TOKENIZERS["en"])["tokenizer"]
    return _IMMERSION_TOKENIZER_FUNCS[tokenizer_key](paragraph, exclude_proper_nouns)


# ---------- 生词覆盖率(跟沉浸模式共用底层分词器，但统计口径不同：这里要统计"这篇文章一共多少个
# 词"，所以不筛词性、不去重，跟前端"约 N 词"的字数统计口径保持一致；沉浸模式那套 tokenize_xx()
# 是特意筛过的实义词候选集，直接拿来当分母会把覆盖率算得偏高，所以中/日/韩单独写这三个"数全部"版本) ----------

def tokenize_coverage_zh(paragraph: str) -> list:
    return [w for w in jieba.cut(paragraph) if w.strip() and re.search(r"[\w一-鿿]", w)]


def tokenize_coverage_ja(paragraph: str) -> list:
    tokens = []
    for token in _get_janome_tokenizer().tokenize(paragraph):
        word = token.surface.strip()
        if not word or (len(word) == 1 and _JA_HIRAGANA_RE.match(word)):
            continue
        tokens.append(word)
    return tokens


def tokenize_coverage_ko(paragraph: str) -> list:
    tokens = []
    for m in _KO_TOKEN_RE.finditer(paragraph):
        stem = m.group(0)
        for suf in _KO_PARTICLE_SUFFIXES:
            if stem.endswith(suf) and len(stem) > len(suf):
                stem = stem[: -len(suf)]
                break
        if stem:
            tokens.append(stem)
    return tokens


COVERAGE_TOKENIZERS = {
    "zh": tokenize_coverage_zh,
    "ja": tokenize_coverage_ja,
    "ko": tokenize_coverage_ko,
}


def compute_immersion_replace_counts(candidate_counts: list, ratio: float) -> list:
    """candidate_counts[i] = 第 i 段候选词数量；固定比例，每段都按同一个百分比换词，
    不随段落顺序递增。"""
    return [min(n_candidates, round(ratio / 100 * n_candidates)) for n_candidates in candidate_counts]


def build_immersion_prompt(paragraph_group: list, learning_language: str, explain_language: str,
                            known_vocab: list, source_priority: str) -> str:
    """paragraph_group: [{"index", "text", "candidates", "replace_count"}, ...]"""
    lang_label = LANGUAGE_LABELS.get(learning_language, learning_language)
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)

    listing = "\n\n".join(
        f'段落{p["index"]}(需要替换{p["replace_count"]}个词): "{p["text"]}"\n'
        f'候选词(只能从这些词里选，不要选列表外的词): {"、".join(p["candidates"])}'
        for p in paragraph_group
    )

    if source_priority == "vocab" and known_vocab:
        priority_hint = f"优先选下面这个用户正在学的{lang_label}生词表里已有对应意思的词：{', '.join(known_vocab)}；生词表里没有对应意思的，再从候选词里挑常见词翻译"
    else:
        priority_hint = f"优先挑常见、高频的{lang_label}词汇，不要选生僻词"

    return (
        f"你在帮一个正在学{lang_label}的用户做「沉浸式阅读」——把母语文章里的一部分实义词换成对应的"
        f"{lang_label}词，读起来大部分还是母语，但穿插一些{lang_label}词帮助学习。\n"
        f"{priority_hint}。\n"
        "每个段落后面给了一份「候选词」列表(已经按词性筛过，都是名词/动词/形容词/副词这类实义词)，"
        "请从每段候选词列表里，挑出题目要求数量的词，翻译成对应的" + lang_label + "词。"
        "只能选候选词列表里原样出现的词，不要自己造词或选列表之外的词。\n\n"
        f"{listing}\n\n"
        '请以 JSON 格式返回：{"paragraphs": [{"index": 段落编号(数字), "substitutions": '
        f'[{{"original_word": "母语原词(必须是候选词列表里的原词)", "target_word": "翻译成的{lang_label}词", '
        f'"ipa": "该{lang_label}词的注音(音标/拼音/罗马音等，没有就留空字符串)", '
        '"pos": "词性缩写，如 n./v./adj./adv.，没有就留空字符串"}]}]}\n'
        "只返回这个 JSON，不要有其他文字。"
    )


class ImmersionPlanRequest(BaseModel):
    content: str
    source_language: str = ""  # 文章本身的语言；留空(默认)由后端从内容自动检测，不要传文档的 learning_language
    learning_language: str = "en"
    ratio: float = 20  # 百分比，固定值，不随段落递增
    exclude_proper_nouns: bool = True
    source_priority: str = "vocab"  # "vocab" | "frequency"


class ImmersionSubstitution(BaseModel):
    original_word: str
    target_word: str
    ipa: str = ""
    pos: str = ""


class ImmersionParagraphPlan(BaseModel):
    index: int
    substitutions: list[ImmersionSubstitution]


class ImmersionPlanResponse(BaseModel):
    paragraphs: list[ImmersionParagraphPlan]


@app.post("/api/immersion/plan", response_model=ImmersionPlanResponse)
@limiter.limit("20/minute")
async def get_immersion_plan(request: Request, req: ImmersionPlanRequest, user: dict = Depends(get_current_user)):
    if req.learning_language not in LANGUAGE_LABELS:
        raise HTTPException(400, f"Unsupported target language: {req.learning_language}")
    if req.source_priority not in IMMERSION_SOURCE_PRIORITY_CHOICES:
        raise HTTPException(400, "Unsupported word selection strategy")

    # 沉浸模式一篇文章要拆好几次 AI 调用，公共体验额度经不起这么用，只对配了自己 key 的用户开放。
    own_key = user.get("ai_api_keys", {}).get(user.get("ai_provider", "deepseek"), "")
    if not own_key:
        raise HTTPException(400, "Immersion mode takes several AI calls per article, so it's only available to users with their own AI key configured — add one in Settings")

    # 跟前端 renderTextDocument() 的 content.split(/\n+/) + 去空段 保持段落索引完全对齐，
    # 这里是等价写法：按换行切开，过滤掉空段。
    paragraphs = [p.strip() for p in re.split(r"\n+", req.content) if p.strip()]
    if not paragraphs:
        return ImmersionPlanResponse(paragraphs=[])

    # 文章母语从内容自动检测(字符区间判断，中/日/韩等直接可辨；拉丁语系统一按英语规则分词，
    # 对法/西/德也够用——同样是空格分词+首字母大写判专名)。请求里显式传了就用传的。
    source_language = req.source_language.strip() or detect_learning_language(req.content)
    candidates_per_paragraph = [
        extract_immersion_candidates(p, source_language, req.exclude_proper_nouns) for p in paragraphs
    ]
    replace_counts = compute_immersion_replace_counts(
        [len(c) for c in candidates_per_paragraph], req.ratio
    )

    known_vocab = []
    if req.source_priority == "vocab":
        vocab_rows = await db_list_vocab(user["id"])
        known_vocab = [
            v["word"] for v in vocab_rows
            if v.get("learning_language") == req.learning_language and v.get("word")
        ][:80]  # 避免生词表太长把 prompt 撑爆

    explain_language = resolve_explain_language(user)

    groups = []
    current_group = []
    for i, (para_text, candidates, count) in enumerate(zip(paragraphs, candidates_per_paragraph, replace_counts)):
        if count <= 0 or not candidates:
            continue
        current_group.append({"index": i, "text": para_text, "candidates": candidates, "replace_count": count})
        if len(current_group) >= IMMERSION_PARAGRAPH_CHUNK_SIZE:
            groups.append(current_group)
            current_group = []
    if current_group:
        groups.append(current_group)

    plan_paragraphs = {}
    for group in groups:
        prompt = build_immersion_prompt(group, req.learning_language, explain_language, known_vocab, req.source_priority)
        raw = await call_ai_for_user(prompt, user, json_mode=True)
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            continue
        for p in parsed.get("paragraphs", []):
            idx = p.get("index")
            if not isinstance(idx, int) or not (0 <= idx < len(candidates_per_paragraph)):
                continue
            valid_candidates = set(candidates_per_paragraph[idx])
            subs = []
            for s in p.get("substitutions", []):
                original = (s.get("original_word") or "").strip()
                target = (s.get("target_word") or "").strip()
                # 只信任真的来自候选词列表的词，防止 AI 编出文章里没有的词导致前端替换失败/找不到位置。
                if not original or not target or original not in valid_candidates:
                    continue
                subs.append(ImmersionSubstitution(
                    original_word=original, target_word=target,
                    ipa=s.get("ipa", ""), pos=s.get("pos", ""),
                ))
            if subs:
                plan_paragraphs[idx] = subs

    return ImmersionPlanResponse(
        paragraphs=[
            ImmersionParagraphPlan(index=idx, substitutions=subs)
            for idx, subs in sorted(plan_paragraphs.items())
        ]
    )


# ---------- AI 文章推荐(按学习语言匹配新闻源，拉标题 + AI 按难度/话题筛选打标签) ----------

# 每种学习语言对应的新闻源。name 是展示给用户、也是保存勾选时用的标识；topic 是话题
# (见 NEWS_TOPICS)，用户可以按来源和话题勾选(/api/news-sources)。同一个来源可以有多条。
# 2026-12-23 逐一实测过都能抓到当天内容。实测不可用而去掉的：KBS World(RSS 已经没有条目)、
# NHK(RSS 停在 2026-08)；NPR 直接 403；한겨레/경향/tagesschau 的 robots.txt 明确拒绝 AI 使用，没有加。
# 某个源以后失效或改版，把对应条目删掉/换新地址即可，fetch_headlines() 单个源失败不影响其它源。
# de/fr/ja 原本想接各家的"简易/学习者"专区，但要么没有公开 RSS、要么是非标准接口；现在是常规新闻，
# AI 推荐时会按用户水平挑难度适中的文章。
# 抓 RSS / robots.txt 时如实报自己的名字。之前写的是 "Mozilla/5.0"，Guardian 会把这种
# 冒充浏览器的请求直接 403(2026-12-23 实测)，结果推荐里一直没有它的文章。
HTTP_USER_AGENT = "Contextia/1.0 (+https://contextia.up.railway.app)"

NEWS_TOPICS = ["news", "tech", "business", "science", "health", "culture"]
LANGUAGE_SOURCES = {
    "en": [
        {"name": "BBC", "topic": "news", "url": "https://feeds.bbci.co.uk/news/rss.xml"},
        {"name": "BBC", "topic": "tech", "url": "https://feeds.bbci.co.uk/news/technology/rss.xml"},
        {"name": "BBC", "topic": "business", "url": "https://feeds.bbci.co.uk/news/business/rss.xml"},
        {"name": "BBC", "topic": "science", "url": "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml"},
        {"name": "BBC", "topic": "health", "url": "https://feeds.bbci.co.uk/news/health/rss.xml"},
        {"name": "BBC", "topic": "culture", "url": "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml"},
        {"name": "Guardian", "topic": "news", "url": "https://www.theguardian.com/world/rss"},
        {"name": "Guardian", "topic": "tech", "url": "https://www.theguardian.com/uk/technology/rss"},
        {"name": "Guardian", "topic": "business", "url": "https://www.theguardian.com/uk/business/rss"},
        {"name": "Guardian", "topic": "science", "url": "https://www.theguardian.com/science/rss"},
        {"name": "Guardian", "topic": "health", "url": "https://www.theguardian.com/society/health/rss"},
        {"name": "Guardian", "topic": "culture", "url": "https://www.theguardian.com/culture/rss"},
        {"name": "The Conversation", "topic": "news", "url": "https://theconversation.com/global/articles.atom"},
        {"name": "The Conversation", "topic": "tech", "url": "https://theconversation.com/uk/technology/articles.atom"},
        {"name": "The Conversation", "topic": "business", "url": "https://theconversation.com/uk/business/articles.atom"},
        {"name": "The Conversation", "topic": "science", "url": "https://theconversation.com/uk/environment/articles.atom"},
        {"name": "The Conversation", "topic": "health", "url": "https://theconversation.com/uk/health/articles.atom"},
        {"name": "The Conversation", "topic": "culture", "url": "https://theconversation.com/uk/arts/articles.atom"},
    ],
    "ko": [
        {"name": "연합뉴스", "topic": "news", "url": "https://www.yna.co.kr/rss/news.xml"},
        {"name": "연합뉴스", "topic": "business", "url": "https://www.yna.co.kr/rss/economy.xml"},
        {"name": "연합뉴스", "topic": "health", "url": "https://www.yna.co.kr/rss/health.xml"},
        {"name": "연합뉴스", "topic": "culture", "url": "https://www.yna.co.kr/rss/culture.xml"},
        {"name": "BBC 코리아", "topic": "news", "url": "https://feeds.bbci.co.uk/korean/rss.xml"},
    ],
    "ja": [
        {"name": "BBC 日本語", "topic": "news", "url": "https://feeds.bbci.co.uk/japanese/rss.xml"},
    ],
    "fr": [
        {"name": "RFI", "topic": "news", "url": "https://www.rfi.fr/fr/rss"},
        {"name": "RFI", "topic": "business", "url": "https://www.rfi.fr/fr/%C3%A9conomie/rss"},
        {"name": "The Conversation", "topic": "news", "url": "https://theconversation.com/fr/articles.atom"},
        {"name": "The Conversation", "topic": "tech", "url": "https://theconversation.com/fr/technologie/articles.atom"},
    ],
    "de": [
        {"name": "DW", "topic": "news", "url": "https://rss.dw.com/rdf/rss-de-top"},
        {"name": "DW", "topic": "news", "url": "https://rss.dw.com/rdf/rss-de-all"},
        {"name": "DW", "topic": "business", "url": "https://rss.dw.com/rdf/rss-de-eco"},
        {"name": "DW", "topic": "science", "url": "https://rss.dw.com/rdf/rss-de-wissenschaft"},
        {"name": "DW", "topic": "culture", "url": "https://rss.dw.com/rdf/rss-de-cul"},
    ],
    "es": [
        {"name": "BBC Mundo", "topic": "news", "url": "https://feeds.bbci.co.uk/mundo/rss.xml"},
        {"name": "The Conversation", "topic": "news", "url": "https://theconversation.com/es/articles.atom"},
    ],
    "zh": [
        {"name": "BBC 中文", "topic": "news", "url": "https://www.bbc.com/zhongwen/simp/index.xml"},
        {"name": "DW 中文", "topic": "news", "url": "https://rss.dw.com/xml/rss-chi-all"},
        {"name": "RFI 中文", "topic": "news", "url": "https://www.rfi.fr/cn/rss"},
        {"name": "RFA 中文", "topic": "news", "url": "https://www.rfa.org/mandarin/rss2.xml"},
    ],
}
# zh 目前唯一的用途是"母语新闻"接口
# (母语=界面语言=zh 的用户)，不参与 AI 推荐(推荐是给"正在学的语言"配的，没人会选择学母语)。

# 用户自己的水平设置(CEFR)，按"用户+学习语言"存在 user_language_level 表里，
# 不再按学习语言写死一个固定描述——这几句描述是喂给 AI 内部 prompt 用的，不是用户可见文案。
CEFR_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2"]
CEFR_LEVEL_DESC = {
    "A1": "入门，只认识最基础的日常词汇和短句",
    "A2": "初级，能看懂简单、熟悉话题的句子",
    "B1": "中级，能读懂中等复杂度、熟悉话题的文章大意",
    "B2": "中高级，能读懂较复杂文章的主旨",
    "C1": "高级，能读懂大部分有难度的长文章",
    "C2": "精通，几乎能轻松读懂任何内容",
}
DEFAULT_LEVEL = "B1"

_recommend_cache = {}  # (user_id, learning_language) -> {"data": [...], "ts": datetime}
RECOMMEND_CACHE_SECONDS = 3 * 60 * 60

_native_news_cache = {}  # (user_id, ui_language) -> {"data": [...], "ts": datetime}

# 推荐列表/母语新闻卡片上展示的"真实原文摘录"——RSS 源本身只给标题+一句话摘要
# (BBC/Guardian 这些都是故意不把全文塞进 RSS 里的，为了把流量导回自己网站)，要让用户
# 不用跳转就能先读到几段真实原文，只能像"网址导入"那个功能一样真的去访问原网页提取正文。
# 跟整篇转载不是一回事：只截取前面一小段 + 明确的"阅读全文"链接跳回原文，是新闻类
# 聚合产品(Apple News/Google News 这类)通行的做法。
# 正文本身按 URL 缓存(不分用户)，同一篇文章不用每个人都各自重新抓一次；AI 摘要额外
# 按(URL, 讲解语言)缓存，因为不同用户的讲解语言可能不同。
_article_fulltext_cache = {}  # url -> {"text": "", "ts": datetime}
_article_summary_cache = {}  # (url, explain_language) -> {"text": "", "ts": datetime}
ARTICLE_CACHE_SECONDS = 12 * 60 * 60  # 正文/摘要基本不会变，缓存久一点减少重复访问原站
EXCERPT_CHAR_LIMIT = 500

# BBC 的 robots.txt 里明文写了"No using BBC content to create summaries for your own use"，
# 这是专门针对"拿它的内容做总结"这件事写的，比一般的反爬条款更直接、更对号入座——真实原文摘录
# (未改写、附来源链接)仍然保留，但 AI 总结这个功能对 BBC 系的源要停用，避免明知对方明确反对
# 还继续做，这在版权纠纷里是比"不知情"严重得多的过错程度。
# The Conversation 同样处理：robots.txt 逐个点名拒绝 AI 抓取(包括我们用的 DeepSeek)，
# 而且文章是 CC BY-ND 协议(可以署名转载，不能改写)，所以只存原文，不做 AI 总结。
NO_AI_SUMMARY_DOMAINS = ("bbc.co.uk", "bbc.com", "bbci.co.uk", "theconversation.com")


# 权利人要求下架时用的屏蔽名单(逗号分隔的域名，比如 "example.com,news.example.org")：
# 名单里的域名不再出现在推荐/母语新闻里，也不能通过网址导入或"现在阅读"抓取。配在 Railway
# 环境变量里，改完重新部署即生效，不用改代码。已经存进用户账号的副本按 mobile/README.md
# "版权方下架处理"一节的 SQL 删除。
BLOCKED_SOURCE_DOMAINS = tuple(
    d.strip().lower() for d in os.environ.get("BLOCKED_SOURCE_DOMAINS", "").split(",") if d.strip()
)


def _host_matches(url: str, domains) -> bool:
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        return False
    return any(host == d or host.endswith("." + d) for d in domains)


def _is_source_blocked(url: str) -> bool:
    return _host_matches(url, BLOCKED_SOURCE_DOMAINS)


def _is_ai_summary_blocked(url: str) -> bool:
    return _host_matches(url, NO_AI_SUMMARY_DOMAINS) or _is_source_blocked(url)


# 抓取正文存成文档之前，先看一眼目标站点的 robots.txt 有没有明确禁止——这是审核/合规层面
# "我们主动遵守网站规则"的一个姿态，不是走个形式：真遇到 Disallow: / 这种明确拒绝的
# (比如 KBS World)，就不抓正文存库，只退回"跳转去源站阅读"这条路。查不到/抓不到
# robots.txt 时按惯例默认允许——没有 robots.txt 通常就代表没有限制，不能反过来当作禁止。
_robots_cache = {}  # "scheme://host" -> {"parser": RobotFileParser, "ts": datetime}
ROBOTS_CACHE_SECONDS = 24 * 60 * 60


async def _is_fetch_allowed(url: str) -> bool:
    if _is_source_blocked(url):
        return False
    try:
        parsed = urlparse(url)
        origin = f"{parsed.scheme}://{parsed.netloc}"
    except Exception:
        return True

    now = datetime.now(timezone.utc)
    cache_entry = _robots_cache.get(origin)
    if not cache_entry or (now - cache_entry["ts"]).total_seconds() >= ROBOTS_CACHE_SECONDS:
        robots_text = ""
        try:
            async with httpx.AsyncClient(timeout=5, follow_redirects=True) as client:
                res = await client.get(f"{origin}/robots.txt", headers={"User-Agent": HTTP_USER_AGENT})
            if res.status_code == 200:
                robots_text = res.text
        except Exception:
            robots_text = ""
        parser = RobotFileParser()
        parser.parse(robots_text.splitlines())
        cache_entry = {"parser": parser, "ts": now}
        _robots_cache[origin] = cache_entry

    try:
        return cache_entry["parser"].can_fetch("*", url)
    except Exception:
        return True


async def _fetch_article_fulltext(url: str) -> str:
    """返回这篇文章提取出来的正文，抓不到就返回空字符串——调用方要能接受"没有摘录"
    这个结果，不能因为个别源打不开就影响整个推荐列表。"""
    now = datetime.now(timezone.utc)
    cache_entry = _article_fulltext_cache.get(url)
    if cache_entry and (now - cache_entry["ts"]).total_seconds() < ARTICLE_CACHE_SECONDS:
        return cache_entry["text"]

    full_text = ""
    try:
        downloaded = await asyncio.wait_for(asyncio.to_thread(trafilatura.fetch_url, url), timeout=8)
        if downloaded:
            extracted = await asyncio.to_thread(
                trafilatura.extract, downloaded, include_comments=False, include_tables=False, favor_precision=True,
            )
            full_text = (extracted or "").strip()
    except Exception:
        full_text = ""

    _article_fulltext_cache[url] = {"text": full_text, "ts": now}
    return full_text


def _truncate_excerpt(full_text: str, limit: int = EXCERPT_CHAR_LIMIT) -> str:
    if not full_text:
        return ""
    if len(full_text) <= limit:
        return full_text
    truncated = full_text[:limit]
    # 尽量卡在段落/句子边界截断，不要把一个单词硬切一半；找不到合适边界就直接硬截。
    cut = max(truncated.rfind("\n"), truncated.rfind(". "), truncated.rfind("。"))
    if cut > limit * 0.6:
        truncated = truncated[: cut + 1]
    return truncated.strip() + "…"


async def _attach_excerpts(results: list) -> list:
    full_texts = await asyncio.gather(
        *(_fetch_article_fulltext(r["url"]) for r in results), return_exceptions=True,
    )
    for r, full_text in zip(results, full_texts):
        r["excerpt"] = _truncate_excerpt(full_text) if isinstance(full_text, str) else ""
        r["aiSummaryBlocked"] = _is_ai_summary_blocked(r["url"])
    return results


def build_article_summary_prompt(full_text: str, summary_language: str) -> str:
    # summary_language 是"总结要用什么语言写"，不是用户的讲解语言——AI Picks 推荐的文章
    # 本身就是用户正在学习的目标语言，总结也用同一种语言写，这样总结本身也是一段目标语言
    # 阅读材料，而不是变成"帮你翻译成母语"的工具，跟这个 App 的定位(通过真实阅读材料学习)
    # 更一致。母语新闻(沉浸模式素材)那边传的是母语本身，两种场景用的都是"文章原来的语言"。
    summary_label = LANGUAGE_LABELS.get(summary_language, summary_language)
    return (
        f"请把下面这篇新闻文章总结成 3-4 段有完整逻辑的{summary_label}文字，覆盖文章提到的关键"
        f"事实、数据、引述和结论，要比一两句话的简短摘要详细得多，帮读者不用看原文也能了解"
        f"文章的主要内容；不要分点列举，不要输出除了摘要本身以外的任何文字，也不要加类似"
        f"「这篇文章讲的是」这种开场白：\n\n{full_text[:6000]}"
    )


def _strip_html(text: str) -> str:
    return re.sub(r"<[^>]+>", "", text or "").strip()


async def _fetch_rss_headlines(source_name: str, feed_url: str, limit: int) -> list:
    items = []
    try:
        # feedparser.parse(url) 自己发网络请求时不认超时参数，源站慢/连不上的话会一直
        # 卡住——七个源顺序抓的话，一个卡住就能把整个请求拖到客户端自己先超时断线
        # (表现为原生壳里的"Load failed"，服务端这边看不到任何报错)。改成自己先用 httpx
        # 带超时把内容抓下来，抓不到就跳过这个源，再把内容交给 feedparser 解析，
        # feedparser 就不会再发起真正的网络请求了。
        async with httpx.AsyncClient(timeout=8, follow_redirects=True) as client:
            res = await client.get(feed_url, headers={"User-Agent": HTTP_USER_AGENT})
        parsed = feedparser.parse(res.content)
        for entry in parsed.entries[:limit]:
            title = entry.get("title", "").strip()
            url = entry.get("link", "").strip()
            if not title or not url:
                continue
            items.append({
                "source": source_name,
                "title": title,
                "summary": _strip_html(entry.get("summary", ""))[:220],
                "url": url,
            })
    except Exception:
        pass
    return items


def _user_news_prefs(user: dict) -> dict:
    try:
        prefs = json.loads(user.get("news_prefs") or "{}")
        return prefs if isinstance(prefs, dict) else {}
    except (json.JSONDecodeError, TypeError):
        return {}


def _news_choices(language: str) -> tuple:
    """这个语言可以勾选的(来源列表, 话题列表)，顺序固定。"""
    feeds = LANGUAGE_SOURCES.get(language, [])
    names = list(dict.fromkeys(f["name"] for f in feeds))
    topics = [topic for topic in NEWS_TOPICS if any(f["topic"] == topic for f in feeds)]
    return names, topics


def _selected_news(user: dict, language: str) -> tuple:
    """用户在这个语言下勾选的(来源, 话题)。没存过、或存的选项后来都被我们删掉了，就当全选。"""
    names, topics = _news_choices(language)
    pref = _user_news_prefs(user).get(language) or {}
    chosen_names = [n for n in names if n in (pref.get("sources") or [])]
    chosen_topics = [topic for topic in topics if topic in (pref.get("topics") or [])]
    return chosen_names or names, chosen_topics or topics


def select_feeds(user: dict, language: str) -> list:
    names, topics = _selected_news(user, language)
    feeds = []
    for name in names:
        own = [f for f in LANGUAGE_SOURCES[language] if f["name"] == name]
        # 有的来源没有用户勾的话题(比如 BBC 코리아 只有综合)，这时用它的全部内容，
        # 不然勾了它却一篇都没有，组合不巧还会整个列表为空。
        feeds.extend([f for f in own if f["topic"] in topics] or own)
    return feeds


HEADLINES_TOTAL = 60  # 喂给 AI 挑选的标题总数上限，来源再多 prompt 也不会跟着变长
HEADLINES_PER_FEED_MAX = 8


async def fetch_headlines(feeds: list) -> list:
    per_feed = max(3, min(HEADLINES_PER_FEED_MAX, HEADLINES_TOTAL // max(1, len(feeds))))
    # 并发抓所有源，而不是一个个顺序抓——顺序抓的话总耗时是所有源耗时之和，源一多
    # 很容易拖到客户端超时；并发抓的话总耗时约等于最慢那一个源，
    # 每个源本身又有上面 8 秒的超时兜底，两个改动一起才真正解决"经常 Load failed"。
    results = await asyncio.gather(*(_fetch_rss_headlines(f["name"], f["url"], per_feed) for f in feeds))
    # 各个源轮流取一条，而不是一个源接一个源地拼：母语新闻只展示前 12 条，按顺序拼的话全是第一家的。
    items = []
    seen_urls = set()
    for rank in range(per_feed):
        for r in results:
            if rank >= len(r) or r[rank]["url"] in seen_urls or _is_source_blocked(r[rank]["url"]):
                continue
            seen_urls.add(r[rank]["url"])
            items.append(r[rank])
    return items


class NewsSourcesRequest(BaseModel):
    language: str
    sources: list[str]
    topics: list[str]


def _news_sources_payload(user: dict, language: str) -> dict:
    names, topics = _news_choices(language)
    chosen_names, chosen_topics = _selected_news(user, language)
    return {
        "sources": [{"name": n, "selected": n in chosen_names} for n in names],
        "topics": [{"id": topic, "selected": topic in chosen_topics} for topic in topics],
    }


@app.get("/api/news-sources")
async def get_news_sources(language: str = "en", user: dict = Depends(get_current_user)):
    return _news_sources_payload(user, language)


@app.post("/api/news-sources")
async def set_news_sources(req: NewsSourcesRequest, user: dict = Depends(get_current_user)):
    names, topics = _news_choices(req.language)
    if not names:
        raise HTTPException(400, "No news sources configured for this language yet")
    chosen_names = [n for n in names if n in req.sources]
    chosen_topics = [topic for topic in topics if topic in req.topics]
    if not chosen_names or not chosen_topics:
        raise HTTPException(400, "Pick at least one source and one topic")

    prefs = _user_news_prefs(user)
    if chosen_names == names and chosen_topics == topics:
        prefs.pop(req.language, None)  # 全选不存，这样以后新加的来源会自动出现
    else:
        prefs[req.language] = {"sources": chosen_names, "topics": chosen_topics}
    raw = json.dumps(prefs, ensure_ascii=False)
    await db_update_user_fields(user["id"], news_prefs=raw)

    # 之前缓存的推荐是按旧勾选抓的，清掉
    for key in [k for k in _recommend_cache if k[0] == user["id"] and k[1] == req.language]:
        _recommend_cache.pop(key, None)
    _native_news_cache.pop((user["id"], req.language), None)
    return _news_sources_payload({**user, "news_prefs": raw}, req.language)


def build_recommend_prompt(items: list, learning_language: str, explain_language: str, level: str) -> str:
    lang_label = LANGUAGE_LABELS.get(learning_language, learning_language)
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)
    level_desc = CEFR_LEVEL_DESC.get(level, CEFR_LEVEL_DESC[DEFAULT_LEVEL])
    listing = "\n".join(f"{i}. [{it['source']}] {it['title']} — {it['summary']}" for i, it in enumerate(items))
    return (
        f"你是一个{lang_label}学习内容推荐助手。用户正在学习{lang_label}，水平：{level}（{level_desc}）。\n"
        f"下面是一批当天的{lang_label}新闻标题和摘要，请帮用户从中挑出 6-8 篇适合精读积累的文章。\n"
        "挑选标准：\n"
        "1) 难度要适中——不要挑长难句堆砌、专业术语密集的深度调查或学术性文章，也不要挑过短的快讯简报\n"
        "2) 话题尽量多样化，覆盖不同领域，不要挑到好几篇话题重复的\n"
        "3) 优先挑叙事性强、可读性好、有完整信息量的文章\n\n"
        f"{listing}\n\n"
        f"请以 JSON 格式返回，其中 tags / difficulty / reason 这三个字段的内容都要用{explain_label}表达"
        f"(不要用{lang_label}或其它语言)：\n"
        '{"picks": [{"index": 原列表序号(数字), '
        f'"tags": ["1到2个{explain_label}话题标签"], '
        f'"difficulty": "用{explain_label}表达的难度，大致对应中等偏易/中等/偏难三档中的一档", '
        f'"reason": "一句话说明推荐理由，用{explain_label}表达，不超过30字"}}]}}\n'
        "只返回这个 JSON，不要有其他文字。"
    )


@app.get("/api/recommendations")
async def get_recommendations(
    refresh: bool = False,
    learning_language: str = "en",
    user: dict = Depends(get_current_user),
):
    if learning_language not in LANGUAGE_SOURCES:
        lang_label = LANGUAGE_LABELS.get(learning_language, learning_language)
        supported = ", ".join(LANGUAGE_LABELS.get(code, code) for code in LANGUAGE_SOURCES)
        raise HTTPException(400, f"No news sources configured for \"{lang_label}\" yet — currently supported: {supported}")

    lang = learning_language
    explain_language = resolve_explain_language(user)
    level = await db_get_user_level(user["id"], lang) or DEFAULT_LEVEL
    cache_key = (user["id"], lang, explain_language, level)
    now = datetime.now(timezone.utc)
    cache_entry = _recommend_cache.get(cache_key)
    if not refresh and cache_entry:
        age = (now - cache_entry["ts"]).total_seconds()
        if age < RECOMMEND_CACHE_SECONDS:
            return cache_entry["data"]

    feeds = select_feeds(user, lang)
    items = await fetch_headlines(feeds)
    if not items:
        source_names = dict.fromkeys(f["name"] for f in feeds)
        raise HTTPException(502, f"{' / '.join(source_names)} is temporarily unreachable, please try again later")

    raw = await call_ai_for_user(build_recommend_prompt(items, lang, explain_language, level), user, json_mode=True)
    try:
        picks = json.loads(raw).get("picks", [])
    except json.JSONDecodeError:
        picks = []

    results = []
    seen_urls = set()
    for p in picks:
        idx = p.get("index")
        if not isinstance(idx, int) or not (0 <= idx < len(items)):
            continue
        item = items[idx]
        if item["url"] in seen_urls:
            continue
        seen_urls.add(item["url"])
        results.append({
            **item,
            "tags": p.get("tags", []),
            "difficulty": p.get("difficulty", ""),
            "reason": p.get("reason", ""),
        })

    results = await _attach_excerpts(results)
    _recommend_cache[cache_key] = {"data": results, "ts": now}
    return results


# ---------- 阅读理解小测 ----------
# 现在读完一篇文章除了查单词/存生词之外没有别的反馈——加一个"读完了自测一下"的环节，
# 用 AI 根据文章内容出几道选择题。题目和选项用 explain_language(用户的讲解语言)写，
# 不是 learning_language，这样即使学习语言还读不利落，也能看懂题目、判断自己是不是真读懂了。
QUIZ_QUESTION_COUNT = 4
QUIZ_CONTENT_CHAR_LIMIT = 6000  # 超长文章只取前面这部分喂给 AI，控制 token 成本


def build_quiz_prompt(content: str, learning_language: str, explain_language: str) -> str:
    learn_label = LANGUAGE_LABELS.get(learning_language, learning_language)
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)
    truncated = content[:QUIZ_CONTENT_CHAR_LIMIT]
    return (
        f"你是一个{learn_label}阅读理解出题助手。用户刚读完下面这篇{learn_label}文章，"
        f"请出 {QUIZ_QUESTION_COUNT} 道选择题，检验用户是不是真的读懂了内容(不是考语法或单词)。\n"
        f"文章内容：\n{truncated}\n\n"
        "出题要求：\n"
        "1) 题目要基于文章明确提到的信息，不要问文章没写的内容，也不要问过于琐碎的细节(比如某个具体数字)\n"
        "2) 4 个选项里只有 1 个正确，干扰项要合理但明确错误，不能似是而非\n"
        "3) 题目顺序尽量跟着文章的行文顺序，覆盖文章不同部分，不要挤在同一段里出题\n\n"
        f"请以 JSON 格式返回，问题(question)/选项(options)/解析(explanation)都用{explain_label}表达"
        f"(不要用{learn_label}或其它语言)：\n"
        '{"questions": [{"question": "题干", "options": ["选项A", "选项B", "选项C", "选项D"], '
        '"correct_index": 正确选项在 options 里的下标(0-3的整数), '
        f'"explanation": "一句话说明为什么选这个，最好引用或复述文章里的依据，用{explain_label}表达"}}]}}\n'
        "只返回这个 JSON，不要有其他文字。"
    )


class QuizQuestion(BaseModel):
    question: str
    options: list[str]
    correct_index: int
    explanation: str = ""


class QuizResponse(BaseModel):
    questions: list[QuizQuestion]


def _parse_quiz_json(raw: str) -> QuizResponse:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        raise HTTPException(502, "AI didn't return a usable quiz — please try again")

    valid_questions = []
    for q in data.get("questions", []):
        options = q.get("options")
        idx = q.get("correct_index")
        if not q.get("question") or not isinstance(options, list) or len(options) != 4:
            continue
        if not isinstance(idx, int) or not (0 <= idx < 4):
            continue
        valid_questions.append(QuizQuestion(
            question=q["question"], options=options, correct_index=idx, explanation=q.get("explanation", ""),
        ))
    if not valid_questions:
        raise HTTPException(502, "AI didn't return a usable quiz — please try again")
    return QuizResponse(questions=valid_questions)


@app.get("/api/comprehension/quiz/{doc_id}", response_model=QuizResponse)
@limiter.limit("10/minute")
async def get_comprehension_quiz(
    request: Request, doc_id: str, refresh: bool = False, user: dict = Depends(get_current_user)
):
    doc = await db_get_document(doc_id)
    if not doc or doc.get("user_id") != user["id"]:
        raise HTTPException(404, "Article not found")

    if not refresh and doc.get("quiz_json"):
        try:
            return QuizResponse(**json.loads(doc["quiz_json"]))
        except (json.JSONDecodeError, ValueError):
            pass  # 缓存的格式坏了就当没有缓存，走下面重新生成

    explain_language = resolve_explain_language(user)
    prompt = build_quiz_prompt(doc.get("content") or "", doc.get("learning_language", "en"), explain_language)
    raw = await call_ai_for_user(prompt, user, json_mode=True)
    quiz = _parse_quiz_json(raw)
    await db_save_document_quiz(doc_id, quiz.model_dump_json())
    return quiz


# ---------- 雅思题型小测 ----------
# 题干/选项用英文(跟真题一样)，只有解析用讲解语言。三种题型：判断(TRUE/FALSE/NOT GIVEN)、
# 原文填空、四选一。单独一个接口，不改上面的普通小测——已经发出去的 App 还在用旧格式。
IELTS_CONTENT_CHAR_LIMIT = 12000  # 真题一篇约 900 词(5500 字符)，这个长度足够覆盖
IELTS_TFNG_ANSWERS = ("TRUE", "FALSE", "NOT GIVEN")
IELTS_BLANK = "_____"
IELTS_MAX_ANSWER_WORDS = 2
IELTS_MIN_QUESTIONS = 4
IELTS_TYPE_ORDER = ("tfng", "completion", "mcq")


def build_ielts_quiz_prompt(content: str, explain_language: str) -> str:
    explain_label = LANGUAGE_LABELS.get(explain_language, explain_language)
    return (
        "你是雅思学术类阅读(IELTS Academic Reading)的出题人。请根据下面这篇英文文章，出一组雅思形式的题目。\n"
        f"文章内容：\n{content[:IELTS_CONTENT_CHAR_LIMIT]}\n\n"
        "一共 10 道题，题干和选项全部用英文，难度接近真题：\n"
        "A) 4 道 tfng：给一句陈述，判断 TRUE / FALSE / NOT GIVEN。FALSE 是原文信息与陈述直接矛盾；"
        "NOT GIVEN 是原文提到了相关话题，但没有说陈述里的这一点，既不能证实也不能否定。三种答案都至少出现一次\n"
        f"B) 3 道 completion：一句话里挖一个空，用 {IELTS_BLANK} 表示。答案必须是原文里连续出现的 1 到 "
        f"{IELTS_MAX_ANSWER_WORDS} 个单词，一字不改地照抄原文，填进去语法要通顺，且只有一个合理答案\n"
        "C) 3 道 mcq：四选一，只有 1 个正确，干扰项用原文出现过的信息来设计，但明确错误\n\n"
        "其他要求：\n"
        "1) 题干要对原文做同义替换，不要照抄原句，这是雅思阅读的考点\n"
        "2) 每种题型内部，题目顺序跟着原文的行文顺序，并覆盖文章的不同部分\n"
        "3) 只根据文章内容判断，不要用文章以外的常识\n\n"
        f"请以 JSON 格式返回，其中 explanation 用{explain_label}写，evidence 照抄英文原文：\n"
        '{"questions": ['
        '{"type": "tfng", "question": "英文陈述句", "answer": "TRUE 或 FALSE 或 NOT GIVEN", "evidence": "...", "explanation": "..."}, '
        f'{{"type": "completion", "question": "带 {IELTS_BLANK} 的英文句子", "answer": "原文里的词", "evidence": "...", "explanation": "..."}}, '
        '{"type": "mcq", "question": "英文题干", "options": ["...", "...", "...", "..."], "answer": "A 或 B 或 C 或 D", "evidence": "...", "explanation": "..."}'
        "]}\n"
        "evidence 是定位答案的那一句原文；NOT GIVEN 就给出最相关的那一句。"
        "explanation 用一两句话说明判断依据，并点出题干和原文之间的同义替换。选项文字前面不要带 A/B/C/D。\n"
        "只返回这个 JSON，不要有其他文字。"
    )


class IeltsQuestion(BaseModel):
    type: str  # "tfng" | "completion" | "mcq"
    question: str
    options: list[str] = []
    answer: str
    evidence: str = ""
    explanation: str = ""


class IeltsQuizResponse(BaseModel):
    questions: list[IeltsQuestion]


def _normalize_for_match(text: str) -> str:
    text = text.replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"\s+", " ", text).strip().lower()


def _parse_ielts_quiz_json(raw: str, content: str) -> IeltsQuizResponse:
    """逐题校验，不合格的直接丢掉：填空答案必须真的在原文里，否则用户永远填不对。"""
    unusable = HTTPException(502, "AI didn't return a usable quiz — please try again")
    # Claude/Gemini 没有强制 JSON 模式，偶尔会包一层 ```json 代码块
    raw = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", raw)
    try:
        items = json.loads(raw)["questions"]
    except (json.JSONDecodeError, KeyError, TypeError):
        raise unusable
    if not isinstance(items, list):
        raise unusable

    passage = _normalize_for_match(content)
    valid = []
    for q in items:
        if not isinstance(q, dict):
            continue
        kind, question, answer = q.get("type"), q.get("question"), q.get("answer")
        if not isinstance(question, str) or not question.strip() or not isinstance(answer, str):
            continue
        answer = answer.strip()
        options = []
        if kind == "tfng":
            answer = answer.upper()
            if answer not in IELTS_TFNG_ANSWERS:
                continue
        elif kind == "completion":
            question, blanks = re.subn(r"_{2,}", IELTS_BLANK, question)
            answer = answer.strip(".,;:\"")
            if blanks != 1 or not 1 <= len(answer.split()) <= IELTS_MAX_ANSWER_WORDS:
                continue
            if not re.search(rf"(?<!\w){re.escape(_normalize_for_match(answer))}(?!\w)", passage):
                continue
        elif kind == "mcq":
            options = q.get("options")
            answer = answer.upper()
            if not isinstance(options, list) or len(options) != 4 or not all(isinstance(o, str) for o in options):
                continue
            if answer not in ("A", "B", "C", "D"):
                continue
        else:
            continue
        # 引用的原句对不上原文就不显示，不能把 AI 编的句子当成原文给用户看
        evidence = q.get("evidence")
        if not isinstance(evidence, str) or _normalize_for_match(evidence) not in passage:
            evidence = ""
        valid.append(IeltsQuestion(
            type=kind, question=question.strip(), options=options, answer=answer,
            evidence=evidence.strip(), explanation=str(q.get("explanation") or ""),
        ))
    if len(valid) < IELTS_MIN_QUESTIONS:
        raise unusable
    valid.sort(key=lambda q: IELTS_TYPE_ORDER.index(q.type))
    return IeltsQuizResponse(questions=valid)


@app.get("/api/comprehension/quiz/{doc_id}/ielts", response_model=IeltsQuizResponse)
@limiter.limit("10/minute")
async def get_ielts_quiz(
    request: Request, doc_id: str, refresh: bool = False, user: dict = Depends(get_current_user)
):
    doc = await db_get_document(doc_id)
    if not doc or doc.get("user_id") != user["id"]:
        raise HTTPException(404, "Article not found")
    if doc.get("learning_language", "en") != "en":
        raise HTTPException(400, "IELTS-style questions are only available for English articles")

    if not refresh and doc.get("ielts_quiz_json"):
        try:
            return IeltsQuizResponse(**json.loads(doc["ielts_quiz_json"]))
        except (json.JSONDecodeError, ValueError):
            pass  # 缓存坏了就重新生成

    content = doc.get("content") or ""
    prompt = build_ielts_quiz_prompt(content, resolve_explain_language(user))
    raw = await call_ai_for_user(prompt, user, json_mode=True, long_output=True)
    quiz = _parse_ielts_quiz_json(raw, content)
    await db_save_document_ielts_quiz(doc_id, quiz.model_dump_json())
    return quiz


class ProficiencyRequest(BaseModel):
    learning_language: str
    level: str


@app.post("/api/proficiency")
async def set_proficiency(req: ProficiencyRequest, user: dict = Depends(get_current_user)):
    if req.level not in CEFR_LEVELS:
        raise HTTPException(400, "Unsupported proficiency level")
    await db_set_user_level(user["id"], req.learning_language, req.level)
    return {"level": req.level}


@app.get("/api/proficiency")
async def get_proficiency(learning_language: str, user: dict = Depends(get_current_user)):
    level = await db_get_user_level(user["id"], learning_language)
    return {"level": level or DEFAULT_LEVEL}


# ---------- 母语新闻抓取(沉浸模式素材，母语=界面语言，不做 AI 难度分级) ----------


@app.get("/api/immersion/native-news")
async def get_native_news(
    refresh: bool = False,
    user: dict = Depends(get_current_user),
):
    native_lang = user.get("ui_language", "en")
    if native_lang not in LANGUAGE_SOURCES:
        lang_label = LANGUAGE_LABELS.get(native_lang, native_lang)
        raise HTTPException(400, f"No native-language news sources configured for \"{lang_label}\" yet")

    cache_key = (user["id"], native_lang)
    now = datetime.now(timezone.utc)
    cache_entry = _native_news_cache.get(cache_key)
    if not refresh and cache_entry:
        age = (now - cache_entry["ts"]).total_seconds()
        if age < RECOMMEND_CACHE_SECONDS:
            return cache_entry["data"]

    feeds = select_feeds(user, native_lang)
    items = await fetch_headlines(feeds)
    if not items:
        source_names = dict.fromkeys(f["name"] for f in feeds)
        raise HTTPException(502, f"{' / '.join(source_names)} is temporarily unreachable, please try again later")

    results = await _attach_excerpts(items[:12])
    _native_news_cache[cache_key] = {"data": results, "ts": now}
    return results


class ArticleSummaryRequest(BaseModel):
    url: str
    language: str = ""  # 文章本身的语言(AI Picks 传学习语言，母语新闻传界面语言)；
    # 留空的话(老版前端还没升级)退回按讲解语言总结，兼容旧行为，不会直接报错


@app.post("/api/recommendations/summary")
@limiter.limit("10/minute")
async def summarize_article(request: Request, req: ArticleSummaryRequest, user: dict = Depends(get_current_user)):
    """给推荐列表/母语新闻卡片上的"AI 总结"按钮用——跟卡片上那段"真实原文摘录"是两回事：
    摘录是原文本身，一字不改；这里是 AI 用自己的话概括全文，给不想跳转看全文、只想
    快速了解大概内容的人用，明确标成"AI 摘要"展示，不能跟摘录混在一起，避免让人误以为
    这是原文。总结用文章本身的语言写(不是用户的讲解语言)，这样总结本身也是一段目标语言
    阅读材料。"""
    if _is_ai_summary_blocked(req.url):
        raise HTTPException(403, "AI summaries are disabled for this source at the source's own request")

    summary_language = req.language or resolve_explain_language(user)
    cache_key = (req.url, summary_language)
    now = datetime.now(timezone.utc)
    cache_entry = _article_summary_cache.get(cache_key)
    if cache_entry and (now - cache_entry["ts"]).total_seconds() < ARTICLE_CACHE_SECONDS:
        return {"summary": cache_entry["text"]}

    full_text = await _fetch_article_fulltext(req.url)
    if not full_text:
        raise HTTPException(502, "Couldn't fetch this article's content — try opening the source article instead")

    summary = await call_ai_for_user(build_article_summary_prompt(full_text, summary_language), user)
    _article_summary_cache[cache_key] = {"text": summary, "ts": now}
    return {"summary": summary}


# ---------- 设置(AI 服务商 + key、Google Sheets 同步开关) ----------

def mask_key(key: str) -> str:
    if not key:
        return ""
    if len(key) <= 8:
        return "*" * len(key)
    return key[:4] + "..." + key[-4:]


@app.get("/api/settings")
async def get_settings(user: dict = Depends(get_current_user)):
    keys = user.get("ai_api_keys", {})
    return {
        "name": user.get("name", ""),
        "is_owner": user.get("is_owner", False),
        "has_password": bool(user.get("password_hash")),
        "has_google": bool(user.get("google_id")),
        "google_email": user.get("google_email") or "",
        "has_apple": bool(user.get("apple_id")),
        "apple_email": user.get("apple_email") or "",
        "email": user.get("email") or "",
        "ai_provider": user.get("ai_provider", "deepseek"),
        "ai_key_status": {
            k: {"has_key": bool(keys.get(k)), "masked": mask_key(keys.get(k, ""))}
            for k in PROVIDER_CONFIG
        },
        "sheets_sync_enabled": user.get("sheets_sync_enabled", False),
        "providers": [{"value": k, "label": v["label"]} for k, v in PROVIDER_CONFIG.items()],
        "house_trial_enabled": bool(HOUSE_AI_API_KEY),
        "house_calls_used": _house_calls_used_today(user),
        "house_calls_total": HOUSE_FREE_CALLS_PER_DAY,
        "ui_language": user.get("ui_language", "en"),
        "ui_languages": UI_LANGUAGES,
        "explain_language": user.get("explain_language", "auto"),
        "explain_language_choices": EXPLAIN_LANGUAGE_CHOICES,
        "ai_relay_base_url": user.get("ai_relay_base_url", ""),
        "ai_relay_model": user.get("ai_relay_model", ""),
        "immersion_target_language": user.get("immersion_target_language", "follow"),
        "immersion_source_priority": user.get("immersion_source_priority", "vocab"),
        "immersion_exclude_proper_nouns": user.get("immersion_exclude_proper_nouns", True),
    }


IMMERSION_SOURCE_PRIORITY_CHOICES = ["vocab", "frequency"]


class SettingsRequest(BaseModel):
    ai_provider: str
    ai_api_key: str = ""  # 留空表示不修改这个服务商已保存的 key
    sheets_sync_enabled: bool = False
    ui_language: str = "en"
    explain_language: str = "auto"
    ai_relay_base_url: str = ""  # 中转站地址，配了之后四个服务商都走这个地址，留空用官方地址
    ai_relay_model: str = ""  # 中转站用的模型名，留空则用各服务商的官方默认模型名
    immersion_target_language: str = "follow"  # 沉浸模式目标语言，"follow" 表示跟随文章的学习语言
    immersion_source_priority: str = "vocab"  # "vocab"=生词本优先 / "frequency"=高频词优先
    immersion_exclude_proper_nouns: bool = True


@app.post("/api/settings")
async def update_settings(req: SettingsRequest, user: dict = Depends(get_current_user)):
    if req.ai_provider not in PROVIDER_CONFIG:
        raise HTTPException(400, "Unsupported AI provider")
    if req.ui_language not in UI_LANGUAGES:
        raise HTTPException(400, "Unsupported interface language")
    if req.explain_language not in EXPLAIN_LANGUAGE_CHOICES:
        raise HTTPException(400, "Unsupported AI explanation language")
    if req.immersion_target_language not in ({"follow"} | set(LANGUAGE_SOURCES.keys())):
        raise HTTPException(400, "Unsupported immersion mode target language")
    if req.immersion_source_priority not in IMMERSION_SOURCE_PRIORITY_CHOICES:
        raise HTTPException(400, "Unsupported immersion mode word selection strategy")

    relay_base_url = req.ai_relay_base_url.strip()
    if relay_base_url and not (relay_base_url.startswith("http://") or relay_base_url.startswith("https://")):
        raise HTTPException(400, "The relay address must be a full URL starting with http:// or https://")

    keys = dict(user.get("ai_api_keys", {}))
    if req.ai_api_key:
        keys[req.ai_provider] = req.ai_api_key
    update_fields = {
        "ai_provider": req.ai_provider,
        "ai_api_keys": keys,
        "ui_language": req.ui_language,
        "explain_language": req.explain_language,
        "ai_relay_base_url": relay_base_url,
        "ai_relay_model": req.ai_relay_model.strip(),
        "immersion_target_language": req.immersion_target_language,
        "immersion_source_priority": req.immersion_source_priority,
        "immersion_exclude_proper_nouns": req.immersion_exclude_proper_nouns,
    }
    if user.get("is_owner"):
        update_fields["sheets_sync_enabled"] = req.sheets_sync_enabled
    await db_update_user_fields(user["id"], **update_fields)
    return {"ok": True}


# ---------- 第三方协同工具同步(Notion) ----------
# 每个用户自己连接自己的 Notion 工作区，不是站长配一个全局 webhook(那是旧的 Google Sheets
# 方案，见 apps_script/Code.gs，只有主账号能用)。技术上跟"关联 Google/Apple 账号"是同一个
# 问题(整页跳转期间拿不到 Authorization header)，复用同一套 nonce -> state 两段式方案；
# 连接成功后也复用 _oauth_success_redirect 重新发一个 session token，让前端走一模一样的
# hash 解析逻辑(见 app.js 的 finishOAuthCallback)，不用另外写一套跳转处理。

NOTION_VERSION = "2022-06-28"


@app.post("/api/integrations/notion/connect-init")
@limiter.limit("10/minute")
async def notion_connect_init(request: Request, user: dict = Depends(get_current_user)):
    _cleanup_stale(_pending_link_nonces)
    nonce = secrets.token_urlsafe(24)
    _pending_link_nonces[nonce] = {"ts": datetime.now(timezone.utc), "user_id": user["id"]}
    return {"nonce": nonce}


@app.get("/api/integrations/notion/authorize")
async def notion_authorize(request: Request, nonce: str = "", platform: str = ""):
    if not NOTION_CLIENT_ID:
        raise HTTPException(500, "This deployment hasn't configured Notion sync (missing NOTION_CLIENT_ID)")
    entry = _pending_link_nonces.pop(nonce, None)
    if not entry:
        raise HTTPException(400, "This connection request has expired, go back to Settings and try again")
    state = _new_oauth_state(link_user_id=entry["user_id"], platform=platform)
    redirect_uri = str(request.base_url) + "api/integrations/notion/callback"
    params = {
        "client_id": NOTION_CLIENT_ID,
        "response_type": "code",
        "owner": "user",
        "redirect_uri": redirect_uri,
        "state": state,
    }
    return RedirectResponse("https://api.notion.com/v1/oauth/authorize?" + urlencode(params))


@app.get("/api/integrations/notion/callback")
async def notion_callback(request: Request, code: str = "", state: str = "", error: str = ""):
    if error:
        raise HTTPException(400, f"Notion authorization failed: {error}")
    if not state or state not in _pending_oauth_states:
        raise HTTPException(400, "This connection request has expired, go back to Settings and try again")
    state_entry = _pending_oauth_states.pop(state)
    user_id = state_entry.get("link_user_id")
    platform = state_entry.get("platform", "")
    if not user_id:
        raise HTTPException(400, "Missing account to connect this to, go back to Settings and try again")

    redirect_uri = str(request.base_url) + "api/integrations/notion/callback"
    basic_auth = base64.b64encode(f"{NOTION_CLIENT_ID}:{NOTION_CLIENT_SECRET}".encode()).decode()
    async with httpx.AsyncClient(timeout=15) as client:
        token_resp = await client.post(
            "https://api.notion.com/v1/oauth/token",
            headers={"Authorization": f"Basic {basic_auth}", "Content-Type": "application/json"},
            json={"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri},
        )
    if token_resp.status_code != 200:
        raise HTTPException(400, f"Failed to exchange Notion authorization code: {token_resp.text}")
    data = token_resp.json()
    access_token = data.get("access_token", "")
    workspace_name = data.get("workspace_name") or ""
    if not access_token:
        raise HTTPException(400, "Notion didn't return an access token")

    await db_upsert_integration(user_id, "notion", _encrypt_key(access_token), workspace_name)
    _audit("notion_connected", user_id=user_id, workspace_name=workspace_name)

    token = await db_create_session(user_id)
    return _oauth_success_redirect(platform, token, "notion_connected=1")


@app.get("/api/integrations")
async def list_integrations(user: dict = Depends(get_current_user)):
    rows = await db_list_integrations(user["id"])
    return [
        {
            "provider": r["provider"],
            "workspace_name": r.get("workspace_name"),
            "target_id": r.get("target_id"),
            "target_label": r.get("target_label"),
        }
        for r in rows
    ]


def _notion_page_title(page: dict) -> str:
    for prop in page.get("properties", {}).values():
        if prop.get("type") == "title":
            texts = prop.get("title", [])
            joined = "".join(t.get("plain_text", "") for t in texts)
            return joined or "(Untitled)"
    return "(Untitled)"


@app.get("/api/integrations/notion/targets")
async def notion_targets(user: dict = Depends(get_current_user)):
    conn = await db_get_integration(user["id"], "notion")
    if not conn:
        raise HTTPException(400, "Notion isn't connected yet")
    access_token = _decrypt_key(conn["access_token"])
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.post(
            "https://api.notion.com/v1/search",
            headers={
                "Authorization": f"Bearer {access_token}",
                "Notion-Version": NOTION_VERSION,
                "Content-Type": "application/json",
            },
            # 只列页面，不列数据库——每条生词/句子笔记同步成一个子页面，不用去匹配数据库
            # 里未知的列结构(用户可能连接一个属性完全不一样的数据库，没法自动对上号)。
            json={"filter": {"value": "page", "property": "object"}, "page_size": 100},
        )
    if resp.status_code != 200:
        raise HTTPException(502, "Couldn't list your Notion pages — try disconnecting and reconnecting")
    return [
        {"id": r["id"], "title": _notion_page_title(r)}
        for r in resp.json().get("results", [])
    ]


class NotionTargetRequest(BaseModel):
    target_id: str
    target_label: str


@app.post("/api/integrations/notion/target")
async def set_notion_target(req: NotionTargetRequest, user: dict = Depends(get_current_user)):
    conn = await db_get_integration(user["id"], "notion")
    if not conn:
        raise HTTPException(400, "Notion isn't connected yet")
    await db_set_integration_target(user["id"], "notion", req.target_id, req.target_label)
    return {"ok": True}


@app.delete("/api/integrations/notion")
async def disconnect_notion(user: dict = Depends(get_current_user)):
    await db_delete_integration(user["id"], "notion")
    return {"ok": True}


async def push_to_notion(user_id: str, title: str, lines: list) -> bool:
    """lines 里每一条变成 Notion 页面正文的一个段落 block，空字符串会被跳过。"""
    conn = await db_get_integration(user_id, "notion")
    if not conn or not conn.get("target_id"):
        return False
    access_token = _decrypt_key(conn["access_token"])
    children = [
        {
            "object": "block", "type": "paragraph",
            "paragraph": {"rich_text": [{"type": "text", "text": {"content": line[:2000]}}]},
        }
        for line in lines if line
    ]
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            resp = await client.post(
                "https://api.notion.com/v1/pages",
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Notion-Version": NOTION_VERSION,
                    "Content-Type": "application/json",
                },
                json={
                    "parent": {"page_id": conn["target_id"]},
                    "properties": {"title": {"title": [{"type": "text", "text": {"content": title[:200]}}]}},
                    "children": children[:100],  # Notion 一次创建页面最多接受 100 个 block
                },
            )
        return resp.status_code == 200
    except Exception:
        return False


# ---------- 保存生词 / 句子笔记(本地 + 可选 Google Sheet / Notion 同步) ----------

async def push_to_sheet(payload: dict) -> bool:
    if not SHEETS_WEBHOOK_URL:
        return False
    try:
        async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
            resp = await client.post(SHEETS_WEBHOOK_URL, json={**payload, "token": SHEETS_TOKEN})
        return resp.status_code == 200
    except Exception:
        return False


class SaveRequest(BaseModel):
    mode: str  # "word" | "passage"
    text: str
    context: str = ""
    explanation: str = ""
    chinese_meaning: str = ""
    ipa: str = ""
    pos: str = ""
    other_forms: str = ""
    source_doc: str = ""
    learning_language: str = "en"


@app.post("/api/save")
async def save_entry(req: SaveRequest, user: dict = Depends(get_current_user)):
    today = datetime.now().strftime("%Y-%m-%d")
    now_iso = datetime.now(timezone.utc).isoformat()
    should_sync = bool(user.get("is_owner")) and bool(user.get("sheets_sync_enabled"))
    explain_language = resolve_explain_language(user)

    if req.mode == "word":
        existing = await db_find_vocab_by_word(user["id"], req.text)
        if existing:
            return {"record": existing, "sheet_synced": False, "duplicate": True}

        record = {
            "id": uuid.uuid4().hex[:12],
            "user_id": user["id"],
            "word": req.text,
            "sentence": req.context,
            "chinese_meaning": req.chinese_meaning,
            "ipa": req.ipa,
            "pos": req.pos,
            "other_forms": req.other_forms,
            "source_doc": req.source_doc,
            "date": today,
            "learning_language": req.learning_language,
            "explain_language": explain_language,
            "added_at": now_iso,
        }
        await db_create_vocab(record)
        synced = False
        if should_sync:
            synced = await push_to_sheet({
                "type": "word",
                "word": req.text,
                "sentence": req.context,
                "chinese_meaning": req.chinese_meaning,
                "ipa": req.ipa,
                "pos": req.pos,
                "other_forms": req.other_forms,
                "source": req.source_doc,
                "date": today,
            })
        # Notion 同步不看 is_owner——每个用户自己连接自己的工作区，跟 Google Sheets
        # 那套"只有主账号能用"的全局 webhook 是两回事。
        await push_to_notion(user["id"], req.text, [
            f"{req.pos} {req.chinese_meaning}".strip(),
            f"IPA: {req.ipa}" if req.ipa else "",
            f"例句: {req.context}" if req.context else "",
            f"其他形态: {req.other_forms}" if req.other_forms else "",
            f"来源: {req.source_doc} · {today}",
        ])
        return {"record": record, "sheet_synced": synced, "sheet_sync_on": should_sync, "duplicate": False}
    else:
        record = {
            "id": uuid.uuid4().hex[:12],
            "user_id": user["id"],
            "sentence": req.text,
            "analysis": req.explanation,
            "source_doc": req.source_doc,
            "date": today,
            "learning_language": req.learning_language,
            "explain_language": explain_language,
            "added_at": now_iso,
        }
        await db_create_sentence_note(record)
        synced = False
        if should_sync:
            synced = await push_to_sheet({
                "type": "sentence",
                "sentence": req.text,
                "analysis": req.explanation,
                "source": req.source_doc,
                "date": today,
            })
        await push_to_notion(user["id"], req.text[:80], [
            req.explanation,
            f"来源: {req.source_doc} · {today}",
        ])
        return {"record": record, "sheet_synced": synced, "sheet_sync_on": should_sync, "duplicate": False}


@app.get("/api/vocab")
async def list_vocab(user: dict = Depends(get_current_user)):
    return await db_list_vocab(user["id"])


@app.get("/api/sentence_notes")
async def list_sentence_notes(user: dict = Depends(get_current_user)):
    return await db_list_sentence_notes(user["id"])


@app.delete("/api/vocab/{item_id}")
async def delete_vocab(item_id: str, user: dict = Depends(get_current_user)):
    target = await db_get_vocab(item_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Vocab entry not found")
    await db_delete_vocab(item_id)
    return {"ok": True}


class VocabEditRequest(BaseModel):
    word: Optional[str] = None
    sentence: Optional[str] = None
    chinese_meaning: Optional[str] = None
    other_forms: Optional[str] = None


@app.patch("/api/vocab/{item_id}")
async def edit_vocab(item_id: str, req: VocabEditRequest, user: dict = Depends(get_current_user)):
    target = await db_get_vocab(item_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Vocab entry not found")
    fields = req.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "No fields to update")
    if "word" in fields and not fields["word"].strip():
        raise HTTPException(400, "Word can't be empty")
    await db_update_vocab_fields(item_id, **fields)
    return {"record": await db_get_vocab(item_id)}


REVIEW_BATCH_SIZE = 20
REVIEW_BATCH_SIZE_MAX = 50


@app.get("/api/review/due-counts")
async def review_due_counts(user: dict = Depends(get_current_user)):
    return await db_count_due_vocab_by_language(user["id"])


@app.get("/api/review/queue")
async def review_queue(learning_language: str, limit: int = REVIEW_BATCH_SIZE, user: dict = Depends(get_current_user)):
    limit = max(1, min(limit, REVIEW_BATCH_SIZE_MAX))
    return await db_list_due_vocab(user["id"], learning_language, limit)


class ReviewMarkRequest(BaseModel):
    item_id: str
    result: str  # "know" | "dont_know"


@app.post("/api/review/mark")
async def review_mark(req: ReviewMarkRequest, user: dict = Depends(get_current_user)):
    if req.result not in ("know", "dont_know"):
        raise HTTPException(400, "Unsupported review result")
    target = await db_get_vocab(req.item_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Vocab entry not found")
    new_level, next_review_at = apply_leitner_result(target.get("srs_level", 0), req.result)
    await db_update_vocab_fields(
        req.item_id, srs_level=new_level, next_review_at=next_review_at,
        last_reviewed_at=datetime.now(timezone.utc),
    )
    await db_log_activity(user["id"], "review_mark", result=req.result)
    return {"record": await db_get_vocab(req.item_id)}


@app.post("/api/activity/read-ping")
async def activity_read_ping(user: dict = Depends(get_current_user)):
    await db_log_activity(user["id"], "read_document")
    return {"ok": True}


@app.delete("/api/sentence_notes/{item_id}")
async def delete_sentence_note(item_id: str, user: dict = Depends(get_current_user)):
    target = await db_get_sentence_note(item_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Sentence note not found")
    await db_delete_sentence_note(item_id)
    return {"ok": True}


class SentenceNoteEditRequest(BaseModel):
    sentence: Optional[str] = None
    analysis: Optional[str] = None


@app.patch("/api/sentence_notes/{item_id}")
async def edit_sentence_note(item_id: str, req: SentenceNoteEditRequest, user: dict = Depends(get_current_user)):
    target = await db_get_sentence_note(item_id)
    if not target or target.get("user_id") != user["id"]:
        raise HTTPException(404, "Sentence note not found")
    fields = req.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "No fields to update")
    if "sentence" in fields and not fields["sentence"].strip():
        raise HTTPException(400, "Sentence can't be empty")
    await db_update_sentence_note_fields(item_id, **fields)
    return {"record": await db_get_sentence_note(item_id)}


# 安卓安装包单独放在 downloads/，不放 frontend/：那个目录会整份打进 iOS/Android App 里。
@app.api_route("/download/contextia.apk", methods=["GET", "HEAD"], include_in_schema=False)
async def download_android_apk():
    if not ANDROID_APK_PATH.exists():
        raise HTTPException(404, "The Android app isn't available right now")
    return FileResponse(ANDROID_APK_PATH, media_type="application/vnd.android.package-archive", filename="Contextia.apk")


app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
