"""
S3 service for uploading and managing project archives
"""

import boto3
from botocore.exceptions import ClientError
from datetime import datetime
import logging

from core.config import settings
from core import aws_clients

logger = logging.getLogger(__name__)


class S3Service:
    """Service for S3 operations"""

    def __init__(self):
        """Initialize S3 service"""
        self.s3_client = aws_clients.client("s3", settings.AWS_REGION)
        self.bucket_name = settings.S3_BUCKET_NAME or settings.PROJECT_ARCHIVES_BUCKET

    def upload_project(
        self, zip_data: bytes, project_name: str
    ) -> tuple[str, str, aws_clients.PresignLifetime]:
        """
        Upload project zip to S3

        Args:
            zip_data: Zip file contents as bytes
            project_name: Name of the project

        Returns:
            Tuple of (s3_key, presigned_url, lifetime). The lifetime is returned rather
            than left for the caller to assume: the URL's real expiry is bounded by the
            credentials that signed it, so a caller that persists `now + 7 days` alongside
            it has stored a fabricated expiry. See `aws_clients.PresignLifetime`.

        Raises:
            Exception: If upload fails
        """
        # Generate S3 key
        timestamp = datetime.utcnow().strftime("%Y%m%d-%H%M%S")
        s3_key = f"projects/{project_name}/{timestamp}/{project_name}.zip"

        logger.info(f"Uploading project to S3: {s3_key}")

        try:
            # Upload to S3
            self.s3_client.put_object(
                Bucket=self.bucket_name,
                Key=s3_key,
                Body=zip_data,
                ContentType="application/zip",
                ServerSideEncryption="AES256",
                Metadata={
                    "project-name": project_name,
                    "created-at": datetime.utcnow().isoformat()
                }
            )

            logger.info(f"Successfully uploaded to S3: {s3_key}")

            # Generate presigned URL
            presigned_url, lifetime = self.generate_presigned_url(s3_key)

            return s3_key, presigned_url, lifetime

        except ClientError as e:
            logger.error(f"Failed to upload to S3: {e}")
            raise Exception(f"S3 upload failed: {str(e)}")

    def generate_presigned_url(
        self,
        s3_key: str,
        expiration: int = 604800  # 7 days in seconds
    ) -> tuple[str, aws_clients.PresignLifetime]:
        """
        Generate presigned URL for S3 object

        The default `expiration` is SEVEN DAYS, and under a scoped role the credentials
        signing it last at most an hour. S3 stops accepting a presigned URL when the
        credentials that signed it expire, so that default was off by two orders of
        magnitude and the error arrived days later as a broken link. `ExpiresIn` is
        therefore clamped to what the credentials can actually honour, and the measured
        lifetime is RETURNED rather than discarded - a caller that needs to show or store
        an expiry must use `lifetime.expires_at`, which is None when the signing
        credentials' expiry cannot be measured, rather than deriving `now + expiration`.

        Args:
            s3_key: S3 object key
            expiration: URL expiration time requested, in seconds (default: 7 days). The
                effective value is min(this, credential time remaining).

        Returns:
            (presigned_url, lifetime)

        Raises:
            Exception: If URL generation fails
        """
        try:
            lifetime = aws_clients.presign_lifetime(expiration)
            presigned_url = self.s3_client.generate_presigned_url(
                "get_object",
                Params={
                    "Bucket": self.bucket_name,
                    "Key": s3_key
                },
                ExpiresIn=lifetime.effective_s
            )

            if lifetime.shortened:
                logger.info(
                    "Presigned URL for %s expires in %ds, not the %ds requested: the "
                    "assumed role's session ends first.",
                    s3_key, lifetime.effective_s, lifetime.requested_s,
                )
            else:
                logger.info(f"Generated presigned URL for {s3_key}")

            return presigned_url, lifetime

        except ClientError as e:
            logger.error(f"Failed to generate presigned URL: {e}")
            raise Exception(f"Presigned URL generation failed: {str(e)}")

    def delete_project(self, s3_key: str) -> bool:
        """
        Delete project from S3

        Args:
            s3_key: S3 object key

        Returns:
            True if successful

        Raises:
            Exception: If deletion fails
        """
        try:
            self.s3_client.delete_object(
                Bucket=self.bucket_name,
                Key=s3_key
            )

            logger.info(f"Deleted S3 object: {s3_key}")

            return True

        except ClientError as e:
            logger.error(f"Failed to delete from S3: {e}")
            raise Exception(f"S3 deletion failed: {str(e)}")

    def check_bucket_accessible(self) -> bool:
        """
        Check if S3 bucket is accessible

        Returns:
            True if accessible, False otherwise
        """
        try:
            self.s3_client.head_bucket(Bucket=self.bucket_name)
            return True
        except ClientError:
            return False

    def get_expiration_time(self, expiration_seconds: int = 604800) -> datetime:
        """
        DEPRECATED - do not use for a presigned URL's expiry.

        This returned `now + 7 days` without consulting the credentials that signed the
        URL, so under a scoped role it stated an expiry a hundred times longer than the
        truth and persisted it. That is a fabricated measurement, which this codebase
        excludes rather than defaults: use the `expires_at` on the `PresignLifetime`
        returned by `generate_presigned_url`, which is None when the expiry cannot be
        measured instead of being derived.

        Kept only so an out-of-tree caller does not break silently, and it now raises.

        Raises:
            NotImplementedError: always.
        """
        raise NotImplementedError(
            "get_expiration_time() derived a presigned URL's expiry from a constant "
            "without consulting the signing credentials. Use "
            "generate_presigned_url()[1].expires_at, which is None when the expiry is "
            "not measurable."
        )
