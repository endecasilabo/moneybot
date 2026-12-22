{{ config(
    materialized='table', 
    tags=[
        'source.gcp',
        'freq.hourly',
        'level.mart',
        'engine.duckdb',
    ],
) }}

select
    job,
    finished_at
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/last_runs.parquet')
