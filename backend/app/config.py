from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    openai_api_key: str = ""
    vlm_base_url: str | None = None
    vlm_model: str = "nvidia/nemotron-3.5-super-vl:free"
    image_detail: str = "low"

    database_url: str = "sqlite:///./data/videoinsight.db"

    window_sec: float = 20.0
    stride_sec: float = 15.0
    frames_per_window: int = 8
    frame_max_width: int = 640
    jpeg_quality: int = 75
    static_diff_threshold: float = 2.5

    cors_origins: list[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
    ]


settings = Settings()