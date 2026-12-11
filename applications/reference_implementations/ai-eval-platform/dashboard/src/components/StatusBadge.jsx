// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
export default function StatusBadge({ passed }) {
  if (passed === null || passed === undefined) return <span className="badge" style={{ background: '#e1e4e8' }}>—</span>
  return passed
    ? <span className="badge pass">PASS</span>
    : <span className="badge fail">FAIL</span>
}
