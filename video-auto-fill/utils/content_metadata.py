"""Controlled content hints from text; all automatic hints remain unreviewed."""
import re
from datetime import datetime, timezone


def source_timestamp(value):
    """Keep unknown source dates unknown, and never substitute the ingestion time."""
    if value is None or value == "" or isinstance(value, bool):
        return None
    try:
        if isinstance(value, (int, float)) or (isinstance(value, str) and value.isdigit()):
            stamp = float(value)
            if stamp > 100_000_000_000:
                stamp /= 1000
            date = datetime.fromtimestamp(stamp, tz=timezone.utc)
        else:
            date = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            # A timestamp without its timezone cannot establish a source publication instant.
            if date.tzinfo is None:
                return None
            date = date.astimezone(timezone.utc)
        if date.year < 1970 or date > datetime.now(timezone.utc):
            return None
        return date.isoformat().replace("+00:00", "Z")
    except (ValueError, TypeError, OSError, OverflowError):
        return None


def source_fields(aweme):
    source_id = str(aweme.get("aweme_id") or "")
    return {
        "description": str(aweme.get("desc") or ""),
        "source_url": f"https://www.douyin.com/video/{source_id}" if source_id else "",
        "source_publish_time": source_timestamp(aweme.get("create_time")),
        "source_platform": "douyin",
    }


TOPICS = {
    "swing": r"挥杆|上杆|下杆|握杆|杆面|重心|击球|\bswing\b|\bdriver\b|\biron\b",
    "short_game": r"短杆|切杆|劈杆|沙坑|\bchip\b|\bpitch\b|\bbunker\b|\bwedge\b",
    "putting": r"推杆|\bputt(?:ing)?\b",
    "course_strategy": r"球场策略|球场管理|下场策略|选杆|攻果岭|\bcourse management\b",
    "rules": r"高尔夫规则|罚杆|抛球|规则解读|\bgolf rules\b",
    "equipment": r"装备|球杆测评|试打|杆身|球杆配置|\bfitting\b|\bequipment\b",
    "tour": r"巡回赛|大满贯|比赛集锦|赛事|\bpga\b|\blpga\b|\btour\b",
    "fitness": r"体能|热身|柔韧|力量训练|\bfitness\b|\bwarm.up\b",
}
PROBLEMS = {
    "slice": r"右曲|右旋|\bslice\b", "hook": r"左曲|左旋|\bhook\b",
    "fat_shot": r"打厚|打地|\bfat shot\b", "thin_shot": r"打薄|剃头|\bthin shot\b",
    "distance": r"距离不足|增加距离|提升距离|击球距离|\bmore distance\b",
    "putting_distance": r"推杆.{0,8}(距离|长短)|长推控制|\blag putt\b",
    "putting_direction": r"推杆.{0,8}(方向|瞄准)|\bputting alignment\b",
    "bunker_escape": r"沙坑.{0,8}(脱困|救球|出球)|沙坑球|\bbunker escape\b",
    "rhythm": r"节奏|\btempo\b|\brhythm\b",
}
FORMATS = {
    "explanation": r"讲解|教学|原理|详解|\bexplain\b",
    "demonstration": r"示范|演示|\bdemonstration\b",
    "drill": r"练习|训练方法|练球方法|\bdrill\b",
    "analysis": r"分析|对比|慢动作|\banalysis\b",
    "highlights": r"集锦|精彩击球|\bhighlights?\b",
    "review": r"测评|评测|试打|\breview\b",
}


def infer_content_metadata(video_info):
    content = f"{video_info.get('title', '')} {video_info.get('description', '')}"
    matches = lambda vocabulary: [key for key, pattern in vocabulary.items() if re.search(pattern, content, re.I)]
    return {
        "schemaVersion": 1,
        "topicIds": matches(TOPICS),
        "problemIds": matches(PROBLEMS),
        "formats": matches(FORMATS),
        # Skill level and teaching correctness need evidence beyond an appealing title.
        "skillLevels": [],
        "reviewStatus": "unreviewed",
        "evidence": "title_description",
    }
