// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { useState } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import Nav from './components/Nav'
import Overview from './pages/Overview'
import EvalRuns from './pages/EvalRuns'
import RunDetail from './pages/RunDetail'
import Pipeline from './pages/Pipeline'
import Prompts from './pages/Prompts'
import Datasets from './pages/Datasets'
import Agents from './pages/Agents'
import Registry from './pages/Registry'
import ModelComparison from './pages/ModelComparison'
import PromptComparison from './pages/PromptComparison'
import RAGHealth from './pages/RAGHealth'
import SafetyScorecard from './pages/SafetyScorecard'
import AgentTrajectory from './pages/AgentTrajectory'
import MultiAgentView from './pages/MultiAgentView'
import Trends from './pages/Trends'
import Regressions from './pages/Regressions'

export default function App() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  return (
    <div className="layout">
      <Nav collapsed={sidebarCollapsed} onToggle={() => setSidebarCollapsed(!sidebarCollapsed)} />
      <main className="main" style={{ marginLeft: sidebarCollapsed ? '56px' : '240px', transition: 'margin-left 0.25s ease' }}>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/pipeline" element={<Pipeline />} />
          <Route path="/runs" element={<EvalRuns />} />
          <Route path="/runs/:jobId" element={<RunDetail />} />

          {/* Per-phase analysis views */}
          <Route path="/models" element={<ModelComparison />} />
          <Route path="/prompt-compare" element={<PromptComparison />} />
          <Route path="/rag" element={<RAGHealth />} />
          <Route path="/trajectory" element={<AgentTrajectory />} />
          <Route path="/trajectory/:jobId" element={<AgentTrajectory />} />
          <Route path="/multi-agent" element={<MultiAgentView />} />
          <Route path="/safety" element={<SafetyScorecard />} />
          <Route path="/trends" element={<Trends />} />
          <Route path="/regressions" element={<Regressions />} />

          {/* Config */}
          <Route path="/prompts" element={<Prompts />} />
          <Route path="/datasets" element={<Datasets />} />
          <Route path="/agents" element={<Agents />} />

          {/* Discovery */}
          <Route path="/registry" element={<Registry />} />

          {/* Fallback */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  )
}
