import logging
import re
import time
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

RETAIL_URL = "https://www.huangjinjiage.cn/"
MARKET_URL = "https://www.sge.com.cn/sjzx/quotation_daily_new"
# 上金所分钟行情（交易时段实时更新，返回当前交易时段的分钟序列与 now 指针）
MARKET_LIVE_URL = "https://www.sge.com.cn/graph/quotations"
RETAIL_BRANDS = {
    "周大福": "内地周大福",
    "老凤祥": "老凤祥",
    "中国黄金": "中国黄金",
    "周生生": "内地周生生",
    "六福珠宝": "内地六福珠宝",
}
# 列表包含收盘价的原始单位到人民币/克的换算因子。
MARKET_CONTRACTS = {
    "上金所 Au99.99": ("Au99.99", "黄金", Decimal("1")),
    "上金所 Ag(T+D)": ("Ag(T+D)", "白银", Decimal("0.001")),
}
MARKET_LOOKBACK = 10
RETAIL_COLUMNS = {"品牌", "黄金价格", "单位", "报价时间"}
MARKET_COLUMNS = {"日期", "合约", "收盘价"}
# 聚合站每日更新，跨零点或延迟数小时属正常；超过该天数视为数据陈旧。
RETAIL_MAX_AGE_DAYS = 3


@dataclass(frozen=True)
class Quote:
    day: date
    brand: str
    metal: str
    price: Decimal
    source: str
    time: str = ""


def session_for_sources() -> requests.Session:
    session = requests.Session()
    # 上金所服务端会间歇性掐断 TLS 握手，需要多次重试加退避。
    retry = Retry(total=5, backoff_factor=2, status_forcelist=(429, 500, 502, 503, 504),
                  respect_retry_after_header=False)
    session.mount("https://", HTTPAdapter(max_retries=retry))
    session.headers["User-Agent"] = "GoldSilverMonitor/1.0 (daily public price check)"
    # 上金所分钟行情接口要求站内 Referer，其余数据源不受影响。
    session.headers["Referer"] = "https://www.sge.com.cn/"
    return session


def read_table(session, url, required, params=None, attempts=1):
    last_error = None
    for round_no in range(1, attempts + 1):
        try:
            response = session.get(url, params=params, timeout=(8, 15))
            response.raise_for_status()
            break
        except requests.RequestException as exc:
            last_error = exc
            if round_no < attempts:
                logging.info("%s 第 %d 轮请求失败，%d 秒后重试", url, round_no, 2 * round_no)
                time.sleep(2 * round_no)
    else:
        raise last_error
    soup = BeautifulSoup(response.content, "html.parser", from_encoding="utf-8")
    rows = []
    found = False
    for table in soup.find_all("table"):
        columns = []
        for tr in table.find_all("tr"):
            header = tr.find_all("th", recursive=False)
            if header:
                columns = [cell.get_text(strip=True) for cell in header]
                found |= required.issubset(columns)
                continue
            cells = tr.find_all("td", recursive=False)
            if required.issubset(columns) and len(cells) == len(columns):
                rows.append(dict(zip(columns, (cell.get_text(strip=True) for cell in cells))))
    if not found:
        raise ValueError(f"未找到报价表头：{', '.join(sorted(required))}")
    return rows, response.url


def positive_price(text: str) -> Decimal:
    if not re.fullmatch(r"(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?", text):
        raise ValueError(f"无有效价格：{text!r}")
    price = Decimal(text.replace(",", ""))
    if price <= 0:
        raise ValueError("报价必须大于零")
    return price


def retail_quote(brand, source_label, rows, url, today):
    matches = [row for row in rows if row["品牌"] == source_label]
    if len(matches) != 1:
        raise ValueError("未找到唯一的内地品牌报价行")
    row = matches[0]
    if row["单位"] != "元/克":
        raise ValueError(f"不支持的单位：{row['单位']!r}")
    day = date.fromisoformat(row["报价时间"])
    age = (today - day).days
    if not 0 <= age <= RETAIL_MAX_AGE_DAYS:
        raise ValueError(f"页面报价日期为 {day}，已超出 {RETAIL_MAX_AGE_DAYS} 天"
                         if age > 0 else f"页面报价日期为 {day}，晚于运行日期 {today}")
    return Quote(day, brand, "黄金", positive_price(row["黄金价格"]), url)


def market_quote(brand, contract, metal, factor, rows, url, start, end):
    matches = [(date.fromisoformat(row["日期"]), row["收盘价"])
               for row in rows if row["合约"] == contract]
    if not matches:
        raise ValueError(f"未找到合约 {contract}")
    latest = max(day for day, _ in matches)
    if not start <= latest <= end:
        raise ValueError(f"交易日 {latest} 超出查询区间")
    closing = [price for day, price in matches if day == latest]
    if len(closing) != 1:
        raise ValueError(f"{latest} 的收盘价行重复")
    return Quote(latest, brand, metal, positive_price(closing[0]) * factor, url)


def live_market_quote(brand, contract, metal, factor, today, session):
    """上金所分钟行情：取当前交易时段最新价（now 指针所在分钟）。非交易时段抛错，回退到日收盘接口。"""
    response = session.get(MARKET_LIVE_URL, params={"instid": contract}, timeout=(8, 15))
    response.raise_for_status()
    payload = response.json()
    times = payload.get("times") or []
    values = payload.get("data") or []
    now = payload.get("now") or ""
    if now not in times:
        raise ValueError(f"{contract} 当前不在交易时段（now={now!r}）")
    idx = len(times) - 1 - times[::-1].index(now)
    price = None
    for i in range(idx, -1, -1):
        try:
            price = positive_price(str(values[i]).strip())
        except (ValueError, IndexError):
            continue
        idx = i
        break
    if price is None:
        raise ValueError(f"{contract} 实时行情无有效价格")
    return Quote(today, brand, metal, price * factor, MARKET_LIVE_URL, times[idx])


def fetch_quotes(today: date) -> tuple[list[Quote], list[str]]:
    quotes, failures = [], []

    def failed(brand, exc):
        message = f"{brand}数据获取失败：{exc}"
        logging.error("%s", message)
        failures.append(message)

    start = today - timedelta(days=MARKET_LOOKBACK)
    end = today - timedelta(days=1)
    with session_for_sources() as session:
        try:
            rows, url = read_table(session, RETAIL_URL, RETAIL_COLUMNS)
        except (requests.RequestException, ValueError) as exc:
            for brand in RETAIL_BRANDS:
                failed(brand, exc)
        else:
            for brand, label in RETAIL_BRANDS.items():
                try:
                    quotes.append(retail_quote(brand, label, rows, url, today))
                except ValueError as exc:
                    failed(brand, exc)

        live_quotes = {}
        for brand, (contract, metal, factor) in MARKET_CONTRACTS.items():
            try:
                live_quotes[brand] = live_market_quote(brand, contract, metal, factor, today, session)
            except (requests.RequestException, ValueError) as exc:
                logging.info("%s 实时行情不可用，回退到收盘价：%s", brand, exc)

        try:
            rows, url = read_table(session, MARKET_URL, MARKET_COLUMNS,
                                   {"start_date": start.isoformat(), "end_date": end.isoformat()},
                                   attempts=3)
        except (requests.RequestException, ValueError) as exc:
            for brand in MARKET_CONTRACTS:
                if brand not in live_quotes:
                    failed(brand, exc)
        else:
            for brand, (contract, metal, factor) in MARKET_CONTRACTS.items():
                if brand in live_quotes:
                    quotes.append(live_quotes[brand])
                    continue
                try:
                    quotes.append(market_quote(brand, contract, metal, factor, rows, url, start, end))
                except ValueError as exc:
                    failed(brand, exc)
        for brand, quote in live_quotes.items():
            if quote not in quotes:
                quotes.append(quote)
    return quotes, failures
