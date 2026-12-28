package com.liziwei.goldmonitor;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** 数据仓库：从 GitHub Pages 拉取 prices.json，解析成模型并缓存。 */
public final class PricesRepository {

    public static final String DATA_URL = "https://liziwei626.github.io/huangjin/prices.json";
    /**
     * 数据源列表：主源 GitHub Pages 在部分网络不可达时，自动尝试 jsDelivr CDN 镜像
     * （prices.json 由每日 workflow 同步提交到仓库 main 分支，发布后主动刷新镜像缓存）。
     */
    public static final String[] SOURCE_URLS = {
            DATA_URL,
            "https://fastly.jsdelivr.net/gh/liziwei626/huangjin@main/prices.json",
            "https://cdn.jsdelivr.net/gh/liziwei626/huangjin@main/prices.json",
    };

    /** 上金所实时行情（Cloudflare Worker 代理，带 CORS，15 秒缓存）。 */
    public static final String LIVE_URL = "https://gold-silver-live.hejieyanghomei520.workers.dev/live";

    /** 一个数据点：epochDay（UTC 天数）+ 价格。 */
    public static final class Point {
        public final long day;
        public final float value;

        Point(long day, float value) {
            this.day = day;
            this.value = value;
        }
    }

    public static final class Series {
        public final String name;
        public final boolean dashed;
        public final List<Point> points = new ArrayList<>();

        Series(String name, boolean dashed) {
            this.name = name;
            this.dashed = dashed;
        }
    }

    public static final class BrandPrice {
        public final String brand;
        public final Float price;
        public final String date;
        public final String change;
        /** 上金所实时行情的分钟时间（HH:mm）；无实时数据时为空串。 */
        public final String time;
        /** 是否处于交易时段（实时价）。 */
        public final boolean live;

        BrandPrice(String brand, Float price, String date, String change) {
            this(brand, price, date, change, "", false);
        }

        BrandPrice(String brand, Float price, String date, String change, String time, boolean live) {
            this.brand = brand;
            this.price = price;
            this.date = date;
            this.change = change;
            this.time = time == null ? "" : time;
            this.live = live;
        }
    }

    public static final class PricesData {
        public final String generatedAt;
        public final List<BrandPrice> brands = new ArrayList<>();
        public final List<BrandPrice> markets = new ArrayList<>();
        public final List<Series> goldSeries = new ArrayList<>();
        public final List<Series> silverSeries = new ArrayList<>();

        PricesData(String generatedAt) {
            this.generatedAt = generatedAt;
        }
    }

    public interface Callback {
        void onResult(PricesData data, Exception error);
    }

    private PricesRepository() {
    }

    /** 先回调缓存（如有），再拉取网络数据回调。 */
    public static void load(Context context, Callback callback) {
        String cached = PricesStore.load(context);
        PricesData cachedData = null;
        if (cached != null) {
            try {
                cachedData = parse(cached);
            } catch (Exception ignored) {
                cachedData = null;
            }
        }
        final PricesData quick = cachedData;
        if (quick != null) {
            callback.onResult(quick, null);
        }
        new Thread(() -> {
            try {
                String json = fetchLatest();
                if (json == null) {
                    callback.onResult(null, new Exception("所有数据源均不可达"));
                    return;
                }
                PricesStore.save(context, json);
                callback.onResult(parse(json), null);
            } catch (Exception e) {
                callback.onResult(null, e);
            }
        }, "gold-repo").start();
    }

    /** 依次尝试主源与镜像源，返回第一个成功读取的数据；全部失败返回 null。 */
    public static String fetchFirstAvailable() {
        for (String url : SOURCE_URLS) {
            try {
                return PricesFetcher.fetch(url);
            } catch (Exception ignored) {
                // 尝试下一个源
            }
        }
        return null;
    }

    /** 拉取上金所实时行情 JSON；失败返回 null。 */
    public static String fetchLive() {
        try {
            return PricesFetcher.fetch(LIVE_URL + "?t=" + System.currentTimeMillis());
        } catch (Exception e) {
            return null;
        }
    }

    /** 把实时行情合并进 prices.json：覆盖上金所两项的 price/time/date/live 字段。 */
    public static String mergeLive(String json) {
        if (json == null) {
            return null;
        }
        String live = fetchLive();
        if (live == null) {
            return json;
        }
        try {
            JSONObject root = new JSONObject(json);
            JSONObject liveRoot = new JSONObject(live);
            JSONArray market = root.optJSONArray("market");
            JSONArray liveMarket = liveRoot.optJSONArray("market");
            if (market == null || liveMarket == null) {
                return json;
            }
            for (int i = 0; i < market.length(); i++) {
                JSONObject m = market.getJSONObject(i);
                String name = m.optString("name");
                for (int j = 0; j < liveMarket.length(); j++) {
                    JSONObject lm = liveMarket.getJSONObject(j);
                    if (!name.equals(lm.optString("name"))) {
                        continue;
                    }
                    if (!lm.isNull("price")) {
                        m.put("price", lm.getDouble("price"));
                    }
                    m.put("time", lm.optString("time", ""));
                    m.put("live", lm.optBoolean("live", false));
                    m.put("date", liveRoot.optString("date", m.optString("date", "")));
                    break;
                }
            }
            root.put("live_updated_at", liveRoot.optString("updated_at", ""));
            return root.toString();
        } catch (Exception e) {
            return json;
        }
    }

    /** 拉取 prices.json 并合并上金所实时行情；全部失败返回 null。 */
    public static String fetchLatest() {
        String json = fetchFirstAvailable();
        if (json == null) {
            return null;
        }
        return mergeLive(json);
    }

    public static PricesData parse(String json) throws Exception {
        JSONObject root = new JSONObject(json);
        PricesData data = new PricesData(root.optString("generated_at", ""));
        JSONArray gold = root.getJSONArray("gold");
        for (int i = 0; i < gold.length(); i++) {
            JSONObject o = gold.getJSONObject(i);
            data.brands.add(new BrandPrice(o.getString("brand"),
                    o.isNull("price") ? null : (float) o.getDouble("price"),
                    o.isNull("date") ? null : o.getString("date"),
                    o.isNull("change") ? null : o.getString("change")));
        }
        JSONArray market = root.getJSONArray("market");
        for (int i = 0; i < market.length(); i++) {
            JSONObject o = market.getJSONObject(i);
            data.markets.add(new BrandPrice(o.getString("name"),
                    o.isNull("price") ? null : (float) o.getDouble("price"),
                    o.isNull("date") ? null : o.getString("date"), null,
                    o.optString("time", ""), o.optBoolean("live", false)));
        }
        JSONObject trend = root.optJSONObject("trend");
        if (trend != null) {
            fillSeries(trend.optJSONObject("gold"), data.goldSeries);
            fillSeries(trend.optJSONObject("silver"), data.silverSeries);
        }
        return data;
    }

    private static void fillSeries(JSONObject group, List<Series> target) throws Exception {
        if (group == null) {
            return;
        }
        JSONArray arr = group.optJSONArray("series");
        if (arr == null) {
            return;
        }
        for (int i = 0; i < arr.length(); i++) {
            JSONObject s = arr.getJSONObject(i);
            Series series = new Series(s.getString("name"), s.optBoolean("dashed", false));
            JSONArray values = s.optJSONArray("values");
            if (values != null) {
                for (int j = 0; j < values.length(); j++) {
                    JSONArray pair = values.getJSONArray(j);
                    series.points.add(new Point(epochDay(pair.getString(0)), (float) pair.getDouble(1)));
                }
            }
            target.add(series);
        }
    }

    /** ISO 日期转 UTC epoch day，避免依赖 java.time（minSdk 21）。 */
    public static long epochDay(String iso) {
        String[] p = iso.split("-");
        java.util.Calendar c = java.util.Calendar.getInstance(
                java.util.TimeZone.getTimeZone("UTC"));
        c.clear();
        c.set(Integer.parseInt(p[0]), Integer.parseInt(p[1]) - 1, Integer.parseInt(p[2]));
        return c.getTimeInMillis() / 86400000L;
    }
}
