# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""SQLite-backed implementation of the ResultStore interface."""

import json
import sqlite3
import zlib
from datetime import datetime, timezone

from eval.models.results import EvaluationJobRecord

from .base import ResultStore


class SQLiteResultStore(ResultStore):
    """SQLite implementation of ResultStore for local development and CI.

    Stores evaluation jobs, compressed trajectories, and baselines
    in a local SQLite database.
    """

    def __init__(self, db_path: str = "eval_results.db") -> None:
        self.db_path = db_path
        self._conn = sqlite3.connect(db_path)
        self._conn.row_factory = sqlite3.Row
        self._create_tables()

    def _create_tables(self) -> None:
        """Create database tables if they don't exist."""
        cursor = self._conn.cursor()
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS eval_jobs (
                job_id TEXT PRIMARY KEY,
                system_type TEXT NOT NULL,
                system_id TEXT NOT NULL,
                dataset_id TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                metric_scores_json TEXT,
                judge_scores_json TEXT,
                agent_results_json TEXT,
                multi_agent_results_json TEXT,
                config_json TEXT,
                pass_fail INTEGER
            )
            """
        )
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS eval_trajectories (
                job_id TEXT NOT NULL,
                scenario_index INTEGER NOT NULL,
                trajectory_json BLOB NOT NULL,
                system_type TEXT,
                PRIMARY KEY (job_id, scenario_index)
            )
            """
        )
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS eval_baselines (
                system_id TEXT NOT NULL,
                dataset_id TEXT NOT NULL,
                metric_scores_json TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                branch TEXT NOT NULL DEFAULT 'main',
                PRIMARY KEY (system_id, dataset_id)
            )
            """
        )
        self._conn.commit()

    # ------------------------------------------------------------------
    # Job persistence
    # ------------------------------------------------------------------

    def save_job(self, job: EvaluationJobRecord) -> str:
        """Serialize and insert an EvaluationJobRecord. Returns the job_id."""
        cursor = self._conn.cursor()
        cursor.execute(
            """
            INSERT OR REPLACE INTO eval_jobs
                (job_id, system_type, system_id, dataset_id, timestamp,
                 metric_scores_json, judge_scores_json, agent_results_json,
                 multi_agent_results_json, config_json, pass_fail)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                job.job_id,
                job.system_type.value,
                job.system_id,
                job.dataset_id,
                job.timestamp.isoformat(),
                json.dumps(
                    [s.model_dump(by_alias=True) for s in job.metric_scores]
                ),
                json.dumps(
                    [s.model_dump(by_alias=True) for s in job.judge_scores]
                )
                if job.judge_scores is not None
                else None,
                json.dumps(
                    [r.model_dump(by_alias=True) for r in job.agent_results]
                )
                if job.agent_results is not None
                else None,
                json.dumps(
                    [r.model_dump(by_alias=True) for r in job.multi_agent_results]
                )
                if job.multi_agent_results is not None
                else None,
                json.dumps(job.config),
                int(job.pass_fail) if job.pass_fail is not None else None,
            ),
        )
        self._conn.commit()
        return job.job_id

    def get_job(self, job_id: str) -> EvaluationJobRecord | None:
        """Fetch a job by ID and deserialize back to EvaluationJobRecord."""
        cursor = self._conn.cursor()
        cursor.execute("SELECT * FROM eval_jobs WHERE job_id = ?", (job_id,))
        row = cursor.fetchone()
        if row is None:
            return None
        return self._row_to_job_record(row)

    def list_jobs(
        self,
        limit: int = 50,
        system_type: str | None = None,
        model: str | None = None,
    ) -> list[dict]:
        """Return job summaries ordered by timestamp DESC with optional filters."""
        query = "SELECT job_id, system_type, system_id, timestamp, pass_fail, config_json FROM eval_jobs"
        conditions: list[str] = []
        params: list[object] = []

        if system_type is not None:
            conditions.append("system_type = ?")
            params.append(system_type)
        if model is not None:
            conditions.append("system_id = ?")
            params.append(model)

        if conditions:
            query += " WHERE " + " AND ".join(conditions)

        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)

        cursor = self._conn.cursor()
        cursor.execute(query, params)
        rows = cursor.fetchall()
        results = []
        for r in rows:
            config = json.loads(r["config_json"]) if r["config_json"] else {}
            trace_id = config.get("trace_id")
            results.append({
                "job_id": r["job_id"],
                "system_type": r["system_type"],
                "system_id": r["system_id"],
                "timestamp": r["timestamp"],
                "pass_fail": bool(r["pass_fail"]) if r["pass_fail"] is not None else None,
                "trace_id": trace_id,
            })
        return results

    def count_jobs(self) -> int:
        """Return total number of stored jobs."""
        cursor = self._conn.cursor()
        cursor.execute("SELECT COUNT(*) FROM eval_jobs")
        return cursor.fetchone()[0]

    # ------------------------------------------------------------------
    # Trajectory persistence
    # ------------------------------------------------------------------

    def save_trajectory(
        self, job_id: str, trajectory_json: str, system_type: str, scenario_index: int
    ) -> None:
        """Compress and store a trajectory JSON linked to a job."""
        compressed = zlib.compress(trajectory_json.encode("utf-8"))
        cursor = self._conn.cursor()
        cursor.execute(
            """
            INSERT OR REPLACE INTO eval_trajectories
                (job_id, scenario_index, trajectory_json, system_type)
            VALUES (?, ?, ?, ?)
            """,
            (job_id, scenario_index, compressed, system_type),
        )
        self._conn.commit()

    def get_trajectory(self, job_id: str, scenario_index: int = 0) -> str | None:
        """Retrieve and decompress a trajectory JSON."""
        cursor = self._conn.cursor()
        cursor.execute(
            "SELECT trajectory_json FROM eval_trajectories WHERE job_id = ? AND scenario_index = ?",
            (job_id, scenario_index),
        )
        row = cursor.fetchone()
        if row is None:
            return None
        return zlib.decompress(row["trajectory_json"]).decode("utf-8")

    # ------------------------------------------------------------------
    # Querying
    # ------------------------------------------------------------------

    def query(
        self,
        system_type: str | None = None,
        system_id: str | None = None,
        dataset_id: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        """Flexible query with filters."""
        sql = "SELECT job_id, system_type, system_id, dataset_id, timestamp, pass_fail, config_json FROM eval_jobs"
        conditions: list[str] = []
        params: list[object] = []

        if system_type is not None:
            conditions.append("system_type = ?")
            params.append(system_type)
        if system_id is not None:
            conditions.append("system_id = ?")
            params.append(system_id)
        if dataset_id is not None:
            conditions.append("dataset_id = ?")
            params.append(dataset_id)
        if start_date is not None:
            conditions.append("timestamp >= ?")
            params.append(start_date)
        if end_date is not None:
            conditions.append("timestamp <= ?")
            params.append(end_date)

        if conditions:
            sql += " WHERE " + " AND ".join(conditions)

        sql += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)

        cursor = self._conn.cursor()
        cursor.execute(sql, params)
        rows = cursor.fetchall()
        results = []
        for r in rows:
            config = json.loads(r["config_json"]) if r["config_json"] else {}
            trace_id = config.get("trace_id")
            results.append({
                "job_id": r["job_id"],
                "system_type": r["system_type"],
                "system_id": r["system_id"],
                "dataset_id": r["dataset_id"],
                "timestamp": r["timestamp"],
                "pass_fail": bool(r["pass_fail"]) if r["pass_fail"] is not None else None,
                "trace_id": trace_id,
            })
        return results

    def get_time_series(
        self, system_id: str, metric_name: str, limit: int = 20
    ) -> list[dict]:
        """Return historical metric values for a system_id + metric_name."""
        cursor = self._conn.cursor()
        cursor.execute(
            """
            SELECT job_id, timestamp, metric_scores_json
            FROM eval_jobs
            WHERE system_id = ?
            ORDER BY timestamp ASC
            LIMIT ?
            """,
            (system_id, limit),
        )
        rows = cursor.fetchall()
        results: list[dict] = []
        for row in rows:
            scores = json.loads(row["metric_scores_json"]) if row["metric_scores_json"] else []
            for score in scores:
                if score.get("name") == metric_name:
                    results.append(
                        {
                            "job_id": row["job_id"],
                            "timestamp": row["timestamp"],
                            "metric_name": metric_name,
                            "mean": score.get("mean"),
                            "median": score.get("median"),
                            "min": score.get("min", score.get("min_val")),
                            "max": score.get("max", score.get("max_val")),
                        }
                    )
                    break
        return results

    # ------------------------------------------------------------------
    # Baselines
    # ------------------------------------------------------------------

    def save_baseline(
        self,
        system_id: str,
        dataset_id: str,
        metric_scores: dict,
        branch: str = "main",
    ) -> None:
        """Upsert a baseline for system_id + dataset_id."""
        cursor = self._conn.cursor()
        cursor.execute(
            """
            INSERT OR REPLACE INTO eval_baselines
                (system_id, dataset_id, metric_scores_json, timestamp, branch)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                system_id,
                dataset_id,
                json.dumps(metric_scores),
                datetime.now(timezone.utc).isoformat(),
                branch,
            ),
        )
        self._conn.commit()

    def get_baseline(self, system_id: str, dataset_id: str) -> dict | None:
        """Retrieve the current baseline for system_id + dataset_id."""
        cursor = self._conn.cursor()
        cursor.execute(
            "SELECT * FROM eval_baselines WHERE system_id = ? AND dataset_id = ?",
            (system_id, dataset_id),
        )
        row = cursor.fetchone()
        if row is None:
            return None
        return {
            "system_id": row["system_id"],
            "dataset_id": row["dataset_id"],
            "metric_scores": json.loads(row["metric_scores_json"]),
            "timestamp": row["timestamp"],
            "branch": row["branch"],
        }

    # ------------------------------------------------------------------
    # Comparison
    # ------------------------------------------------------------------

    def compare_jobs(self, job_id_1: str, job_id_2: str) -> dict:
        """Fetch two jobs and produce a side-by-side comparison dict."""
        job1 = self.get_job(job_id_1)
        job2 = self.get_job(job_id_2)

        if job1 is None or job2 is None:
            missing = []
            if job1 is None:
                missing.append(job_id_1)
            if job2 is None:
                missing.append(job_id_2)
            return {"error": f"Job(s) not found: {', '.join(missing)}"}

        # Build metric lookup for each job
        metrics1 = {s.name: s for s in job1.metric_scores}
        metrics2 = {s.name: s for s in job2.metric_scores}

        all_metric_names = sorted(set(metrics1.keys()) | set(metrics2.keys()))

        metric_comparisons: list[dict] = []
        for name in all_metric_names:
            s1 = metrics1.get(name)
            s2 = metrics2.get(name)
            entry: dict = {"metric": name}

            if s1 is not None:
                entry["job_1_mean"] = s1.mean
            if s2 is not None:
                entry["job_2_mean"] = s2.mean

            if s1 is not None and s2 is not None:
                diff = s2.mean - s1.mean
                entry["absolute_diff"] = diff
                if s1.mean != 0:
                    entry["pct_diff"] = (diff / abs(s1.mean)) * 100
                else:
                    entry["pct_diff"] = None
            metric_comparisons.append(entry)

        return {
            "job_id_1": job_id_1,
            "job_id_2": job_id_2,
            "system_type_1": job1.system_type.value,
            "system_type_2": job2.system_type.value,
            "timestamp_1": job1.timestamp.isoformat(),
            "timestamp_2": job2.timestamp.isoformat(),
            "metrics": metric_comparisons,
        }

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _row_to_job_record(row: sqlite3.Row) -> EvaluationJobRecord:
        """Deserialize a database row into an EvaluationJobRecord."""
        from eval.models.enums import SystemType
        from eval.models.results import (
            AgentEvalResult,
            JudgeScore,
            MetricScore,
            MultiAgentEvalResult,
        )

        metric_scores = [
            MetricScore.model_validate(s)
            for s in json.loads(row["metric_scores_json"])
        ] if row["metric_scores_json"] else []

        judge_scores = (
            [JudgeScore.model_validate(s) for s in json.loads(row["judge_scores_json"])]
            if row["judge_scores_json"]
            else None
        )

        agent_results = (
            [AgentEvalResult.model_validate(r) for r in json.loads(row["agent_results_json"])]
            if row["agent_results_json"]
            else None
        )

        multi_agent_results = (
            [MultiAgentEvalResult.model_validate(r) for r in json.loads(row["multi_agent_results_json"])]
            if row["multi_agent_results_json"]
            else None
        )

        return EvaluationJobRecord(
            job_id=row["job_id"],
            system_type=SystemType(row["system_type"]),
            system_id=row["system_id"],
            dataset_id=row["dataset_id"],
            timestamp=datetime.fromisoformat(row["timestamp"]),
            metric_scores=metric_scores,
            judge_scores=judge_scores,
            agent_results=agent_results,
            multi_agent_results=multi_agent_results,
            config=json.loads(row["config_json"]) if row["config_json"] else {},
            pass_fail=bool(row["pass_fail"]) if row["pass_fail"] is not None else None,
        )
