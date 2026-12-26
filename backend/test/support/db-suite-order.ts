/**
 * Maintenance Phase 5 (B1): explicit, documented file order for the database suites. Vitest's default sequencer
 * orders files by cached duration and failure history, which is unspecified for these suites. This sequencer sorts
 * by file path, so the isolated suite always runs f05 (creates staff users) before the specs that need a user, and
 * f12 (creates the shared F12 fixture) before f13-f21 that require it, then mp3, mp5 and the SM-TIME specs.
 */
import { BaseSequencer, type TestSpecification } from 'vitest/node';

export class PathOrderSequencer extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return Promise.resolve([...files].sort((a, b) => (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0)));
  }
}
