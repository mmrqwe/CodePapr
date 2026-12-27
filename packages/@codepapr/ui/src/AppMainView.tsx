import { AppOverlays } from './AppOverlays';
import { SplitPane } from './components/SplitPane';
import { AppMainLeft } from './AppMainLeft';
import { AppMainRight } from './AppMainRight';
import type { AppMainProps } from './appMainProps';
import './components/workbenchLayout.css';

export function AppMainView(p: AppMainProps) {
  const { openedAppId } = p;
  return (
    <>
      <div className={`h-screen w-screen overflow-hidden bg-base ${openedAppId ? 'invisible' : ''}`}>
      <SplitPane
        direction="horizontal"
        separatorLabel={p.t.resizeSidebar}
        defaultRatio={0.18}
        minFirstSize={200}
        minSecondSize={650}
        className="h-screen w-screen overflow-hidden bg-base select-none"
        firstPaneClassName="bg-base"
        secondPaneClassName="bg-base"
        first={<AppMainLeft {...p} />}
        second={<AppMainRight {...p} />}
      />
      </div>
      <AppOverlays
        workspacePath={p.workspacePath}
        settings={p.settings}
        openedAppId={p.openedAppId}
        showSettings={p.showSettings}
        showCharacters={p.showCharacters}
        showAbout={p.showAbout}
        setShowAbout={p.setShowAbout}
        showProjectSwitcher={p.showProjectSwitcher}
        setShowProjectSwitcher={p.setShowProjectSwitcher}
        showStats={p.showStats}
        setShowStats={p.setShowStats}
        showProjectConfig={p.showProjectConfig}
        setShowProjectConfig={p.setShowProjectConfig}
        setShowSkillMarket={p.setShowSkillMarket}
        showSkillMarket={p.showSkillMarket}
        showCodeReview={p.showCodeReview}
        setShowCodeReview={p.setShowCodeReview}
        showOnboarding={p.showOnboarding}
        setOnboardingDismissed={p.setOnboardingDismissed}
        setShowSettings={p.setShowSettings}
        setShowCharacters={p.setShowCharacters}
        nativeLayerBlocked={p.nativeLayerBlocked}
        activePreviewSession={p.activePreviewSession}
        browserPanelOpen={p.browserPanelOpen}
        browserEngine={p.browserEngine}
      />
    </>
  );
}
