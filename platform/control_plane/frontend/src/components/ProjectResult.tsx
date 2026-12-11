import type { ProjectResponse } from '../types';

interface Props {
  project: ProjectResponse;
  onReset: () => void;
}

/**
 * What the "Download Link Expires" row should say — the decision, separated from the JSX.
 *
 * Exported so it is reachable from a test: this suite has no jsdom and no React Testing
 * Library (see `vitest.config.ts`, `include: ['src/**\/*.test.ts']`), so a rendered
 * assertion is not available and a source-text grep is not a behavioural one. Keeping the
 * three arms in a pure function is what makes the null arm actually provable.
 */
export type ExpiryDisplay =
  | { kind: 'measured'; text: string }
  | { kind: 'unparseable'; raw: string }
  | { kind: 'unmeasured' };

/**
 * The honest reading of `ProjectResponse.expires_at`.
 *
 * THE DEFECT THIS REPLACES: the row called `new Date(project.expires_at).toLocaleString()`
 * unconditionally. The backend legitimately sends `null` (it declares the field
 * `Optional[str]`, and `core.aws_clients.presign_lifetime()` returns `expires_at=None`
 * whenever the signing credentials' own expiry is not measurable), and
 * `new Date(null).toLocaleString()` is the Unix epoch. So the UI printed `1/1/1970` under
 * the words "Download Link Expires" — a date nobody measured, rendered as a measurement.
 * `new Date(undefined)` takes the other route and prints the literal "Invalid Date",
 * which reads like a value the backend sent rather than one this component could not
 * parse.
 *
 * `== null` and not `||`/`??`: an unmeasured expiry is EXCLUDED, never defaulted. There is
 * no value that could stand in for it, because every candidate is a claim. In particular
 * the absence must not resolve to "never expires" (reassuring and false) or to "expired"
 * (alarming and false) — the true statement is that the lifetime was not measured and the
 * link may stop working sooner than requested.
 */
export function describeExpiry(value: string | null | undefined): ExpiryDisplay {
  if (value == null) return { kind: 'unmeasured' };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { kind: 'unparseable', raw: value };
  return { kind: 'measured', text: parsed.toLocaleString() };
}

/**
 * Why the expiry is absent, stated on the surface that shows the absence.
 *
 * The backend DOES compose a precise sentence for this
 * (`core.aws_clients.PresignLifetime.note`) but does not publish it: `ProjectResponse` has
 * no `note` field and `api/routes/projects.py` passes it to `logger.info` only. So this
 * text is deliberately a statement about the CONTRACT — why a null can occur at all —
 * and not a restatement of a measurement the frontend never received. It must stay that
 * way unless `note` reaches the wire; naming a specific credential path from here would be
 * an inference the client cannot make.
 */
export const EXPIRY_UNMEASURED_NOTE =
  'Not measured. The backend records an expiry only when it can measure the lifetime of ' +
  'the credentials that signed this link. S3 stops accepting a presigned URL once those ' +
  'credentials expire, so this link may stop working sooner than requested.';

/** Shown instead of the literal text "Invalid Date" when the raw value will not parse. */
export const EXPIRY_UNPARSEABLE_NOTE =
  'The backend sent a value that is not a recognisable date. Shown exactly as received.';

export default function ProjectResult({ project, onReset }: Props) {
  const handleDownload = () => {
    window.open(project.s3_url, '_blank');
  };

  const formatDate = (dateString: string) => {
    const parsed = new Date(dateString);
    // Render the raw value rather than the literal "Invalid Date" — the same guard the
    // expiry row needs, for the same reason. A measured timestamp is unaffected.
    return Number.isNaN(parsed.getTime()) ? dateString : parsed.toLocaleString();
  };

  const expiry = describeExpiry(project.expires_at);

  return (
    <div className="space-y-6">
      {/* Success Header */}
      <div className="text-center">
        <div className="inline-flex items-center justify-center w-16 h-16 bg-green-100 rounded-full mb-4">
          <svg
            className="w-8 h-8 text-green-600"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path d="M5 13l4 4L19 7"></path>
          </svg>
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-2">
          Project Generated Successfully
        </h2>
        <p className="text-gray-600">
          Your agent project is ready to download and deploy
        </p>
      </div>

      {/* Project Details Card */}
      <div className="card">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">
          Project Details
        </h3>

        <dl className="space-y-3">
          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">Project Name</dt>
            <dd className="text-sm text-gray-900 font-mono">{project.project_name}</dd>
          </div>

          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">Framework</dt>
            <dd className="text-sm text-gray-900 capitalize">{project.framework}</dd>
          </div>

          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">Template</dt>
            <dd className="text-sm text-gray-900 font-mono">{project.template_name}</dd>
          </div>

          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">Infrastructure</dt>
            <dd className="text-sm text-gray-900 capitalize">{project.iac_type}</dd>
          </div>

          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">AWS Region</dt>
            <dd className="text-sm text-gray-900">{project.aws_region}</dd>
          </div>

          <div className="flex justify-between py-2 border-b border-gray-100">
            <dt className="text-sm font-medium text-gray-600">Created</dt>
            <dd className="text-sm text-gray-900">{formatDate(project.created_at)}</dd>
          </div>

          <div className="flex justify-between gap-6 py-2 border-b border-gray-100">
            <dt className="flex-shrink-0 text-sm font-medium text-gray-600">Download Link Expires</dt>
            <dd className="text-sm text-right text-gray-900">
              {expiry.kind === 'measured' && expiry.text}

              {expiry.kind === 'unparseable' && (
                <>
                  <span className="font-mono break-all">{expiry.raw}</span>
                  <span className="block mt-1 text-xs font-normal text-gray-500">
                    {EXPIRY_UNPARSEABLE_NOTE}
                  </span>
                </>
              )}

              {expiry.kind === 'unmeasured' && (
                <>
                  <span className="text-gray-400" aria-hidden="true">
                    &mdash;
                  </span>
                  <span className="sr-only">Not measured</span>
                  <span className="block mt-1 max-w-xs ml-auto text-xs font-normal text-gray-500">
                    {EXPIRY_UNMEASURED_NOTE}
                  </span>
                </>
              )}
            </dd>
          </div>

          {project.tags && Object.keys(project.tags).length > 0 && (
            <div className="py-2">
              <dt className="text-sm font-medium text-gray-600 mb-2">Tags</dt>
              <dd className="flex flex-wrap gap-2">
                {Object.entries(project.tags).map(([key, value]) => (
                  <span
                    key={key}
                    className="inline-flex items-center px-2 py-1 text-xs bg-gray-100 text-gray-700 rounded"
                  >
                    {key}: {value}
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>
      </div>

      {/* Download Instructions */}
      <div className="card bg-blue-50 border-blue-200">
        <h3 className="text-lg font-semibold text-gray-900 mb-2">
          Next Steps
        </h3>
        <ol className="space-y-2 text-sm text-gray-700">
          <li className="flex items-start">
            <span className="flex-shrink-0 w-6 h-6 bg-primary-600 text-white rounded-full flex items-center justify-center mr-2 text-xs font-medium">
              1
            </span>
            <span>Download the project archive using the button below</span>
          </li>
          <li className="flex items-start">
            <span className="flex-shrink-0 w-6 h-6 bg-primary-600 text-white rounded-full flex items-center justify-center mr-2 text-xs font-medium">
              2
            </span>
            <span>Extract the archive and navigate to the project directory</span>
          </li>
          <li className="flex items-start">
            <span className="flex-shrink-0 w-6 h-6 bg-primary-600 text-white rounded-full flex items-center justify-center mr-2 text-xs font-medium">
              3
            </span>
            <span>Review the README.md for deployment instructions</span>
          </li>
          <li className="flex items-start">
            <span className="flex-shrink-0 w-6 h-6 bg-primary-600 text-white rounded-full flex items-center justify-center mr-2 text-xs font-medium">
              4
            </span>
            <span>
              Deploy infrastructure using {project.iac_type === 'cdk' ? 'AWS CDK' : project.iac_type === 'cloudformation' ? 'CloudFormation' : 'Terraform'} in the iac/{project.iac_type}/ directory
            </span>
          </li>
        </ol>
      </div>

      {/* Action Buttons */}
      <div className="flex space-x-4">
        <button
          onClick={handleDownload}
          className="flex-1 btn-primary py-3 text-base"
        >
          Download Project
        </button>
        <button
          onClick={onReset}
          className="btn-secondary py-3 text-base"
        >
          Generate Another
        </button>
      </div>
    </div>
  );
}
