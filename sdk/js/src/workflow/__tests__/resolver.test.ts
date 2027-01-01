/**
 * @fractary/faber - Workflow Resolver Tests
 *
 * Unit tests for the WorkflowResolver class, focusing on context overlay merging.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  WorkflowResolver,
  WorkflowFileConfig,
  WorkflowNotFoundError,
  SSRFError,
} from '../resolver.js';

describe('WorkflowResolver', () => {
  let testDir: string;
  let marketplaceRoot: string;
  let projectRoot: string;
  let resolver: WorkflowResolver;

  beforeEach(() => {
    // Create temp directory for test workflows
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-resolver-test-'));
    marketplaceRoot = path.join(testDir, 'marketplaces');
    projectRoot = path.join(testDir, 'project');

    // Create directory structures (new .fractary/faber/workflows location)
    fs.mkdirSync(path.join(marketplaceRoot, 'fractary-faber/plugins/faber/.fractary/faber/workflows'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(projectRoot, '.fractary/faber/workflows'), { recursive: true });

    resolver = new WorkflowResolver({
      marketplaceRoot,
      projectRoot,
    });
  });

  afterEach(() => {
    // Clean up test directory
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  /**
   * Helper to create a workflow file in the new .fractary/faber/workflows location
   */
  function createWorkflow(
    namespace: 'fractary-faber' | 'project',
    name: string,
    config: Partial<WorkflowFileConfig>
  ): void {
    const basePath =
      namespace === 'fractary-faber'
        ? path.join(marketplaceRoot, 'fractary-faber/plugins/faber/.fractary/faber/workflows')
        : path.join(projectRoot, '.fractary/faber/workflows');

    const fullConfig: WorkflowFileConfig = {
      id: config.id || name,
      phases: config.phases || {
        frame: { enabled: true },
        architect: { enabled: true },
        build: { enabled: true },
        evaluate: { enabled: true },
        release: { enabled: true },
      },
      autonomy: config.autonomy || { level: 'guarded' },
      ...config,
    };

    fs.writeFileSync(path.join(basePath, `${name}.json`), JSON.stringify(fullConfig, null, 2));
  }

  describe('Context Overlay Merging', () => {
    describe('Single Workflow (No Inheritance)', () => {
      it('should return undefined context when no context is defined', async () => {
        createWorkflow('project', 'no-context', {
          id: 'no-context',
        });

        const resolved = await resolver.resolveWorkflow('no-context');

        expect(resolved.context).toBeUndefined();
      });

      it('should preserve global context from single workflow', async () => {
        createWorkflow('project', 'global-only', {
          id: 'global-only',
          context: {
            global: 'Follow coding standards in docs/STANDARDS.md',
          },
        });

        const resolved = await resolver.resolveWorkflow('global-only');

        expect(resolved.context).toBeDefined();
        expect(resolved.context?.global).toBe('Follow coding standards in docs/STANDARDS.md');
        expect(resolved.context?.phases).toBeUndefined();
        expect(resolved.context?.steps).toBeUndefined();
      });

      it('should preserve phase contexts from single workflow', async () => {
        createWorkflow('project', 'phase-only', {
          id: 'phase-only',
          context: {
            phases: {
              build: 'Use React patterns',
              evaluate: 'Require 90% coverage',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('phase-only');

        expect(resolved.context).toBeDefined();
        expect(resolved.context?.global).toBeUndefined();
        expect(resolved.context?.phases?.build).toBe('Use React patterns');
        expect(resolved.context?.phases?.evaluate).toBe('Require 90% coverage');
        expect(resolved.context?.phases?.frame).toBeUndefined();
      });

      it('should preserve step contexts from single workflow', async () => {
        createWorkflow('project', 'step-only', {
          id: 'step-only',
          context: {
            steps: {
              implement: 'Prefer composition over inheritance',
              'generate-spec': 'Include API versioning',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('step-only');

        expect(resolved.context).toBeDefined();
        expect(resolved.context?.steps?.implement).toBe('Prefer composition over inheritance');
        expect(resolved.context?.steps?.['generate-spec']).toBe('Include API versioning');
      });

      it('should preserve all context levels from single workflow', async () => {
        createWorkflow('project', 'full-context', {
          id: 'full-context',
          context: {
            global: 'Global standard',
            phases: {
              build: 'Build phase context',
            },
            steps: {
              implement: 'Step context',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('full-context');

        expect(resolved.context).toBeDefined();
        expect(resolved.context?.global).toBe('Global standard');
        expect(resolved.context?.phases?.build).toBe('Build phase context');
        expect(resolved.context?.steps?.implement).toBe('Step context');
      });
    });

    describe('Two-Level Inheritance', () => {
      beforeEach(() => {
        // Create parent workflow in marketplace
        createWorkflow('fractary-faber', 'base', {
          id: 'base',
          context: {
            global: 'Base global context',
            phases: {
              build: 'Base build context',
              evaluate: 'Base evaluate context',
            },
            steps: {
              implement: 'Base implement step',
            },
          },
        });
      });

      it('should prepend ancestor global context to child global context', async () => {
        createWorkflow('project', 'child', {
          id: 'child',
          extends: 'faber@fractary-faber:base',
          context: {
            global: 'Child global context',
          },
        });

        const resolved = await resolver.resolveWorkflow('child');

        expect(resolved.context?.global).toBe('Base global context\n\nChild global context');
      });

      it('should prepend ancestor phase context to child phase context', async () => {
        createWorkflow('project', 'child-phase', {
          id: 'child-phase',
          extends: 'faber@fractary-faber:base',
          context: {
            phases: {
              build: 'Child build context',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('child-phase');

        expect(resolved.context?.phases?.build).toBe('Base build context\n\nChild build context');
        // Evaluate should come from base only
        expect(resolved.context?.phases?.evaluate).toBe('Base evaluate context');
      });

      it('should override ancestor step context with child step context', async () => {
        createWorkflow('project', 'child-step', {
          id: 'child-step',
          extends: 'faber@fractary-faber:base',
          context: {
            steps: {
              implement: 'Child implement step (overrides base)',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('child-step');

        // Child overrides ancestor for same step ID
        expect(resolved.context?.steps?.implement).toBe('Child implement step (overrides base)');
      });

      it('should merge step contexts when different step IDs', async () => {
        createWorkflow('project', 'child-new-step', {
          id: 'child-new-step',
          extends: 'faber@fractary-faber:base',
          context: {
            steps: {
              'new-step': 'Child new step context',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('child-new-step');

        // Both step contexts should be present
        expect(resolved.context?.steps?.implement).toBe('Base implement step');
        expect(resolved.context?.steps?.['new-step']).toBe('Child new step context');
      });

      it('should inherit ancestor context when child has none', async () => {
        createWorkflow('project', 'no-child-context', {
          id: 'no-child-context',
          extends: 'faber@fractary-faber:base',
          // No context defined
        });

        const resolved = await resolver.resolveWorkflow('no-child-context');

        expect(resolved.context?.global).toBe('Base global context');
        expect(resolved.context?.phases?.build).toBe('Base build context');
        expect(resolved.context?.steps?.implement).toBe('Base implement step');
      });

      it('should use child context when ancestor has none', async () => {
        // Create ancestor without context
        createWorkflow('fractary-faber', 'no-ctx-base', {
          id: 'no-ctx-base',
        });

        createWorkflow('project', 'child-only-context', {
          id: 'child-only-context',
          extends: 'faber@fractary-faber:no-ctx-base',
          context: {
            global: 'Child only global',
          },
        });

        const resolved = await resolver.resolveWorkflow('child-only-context');

        expect(resolved.context?.global).toBe('Child only global');
      });
    });

    describe('Three-Level Inheritance', () => {
      beforeEach(() => {
        // Create grandparent (core)
        createWorkflow('fractary-faber', 'core', {
          id: 'core',
          context: {
            global: 'Core global',
            phases: {
              frame: 'Core frame',
              build: 'Core build',
            },
            steps: {
              'core-step': 'Core step context',
            },
          },
        });

        // Create parent extending core
        createWorkflow('fractary-faber', 'default', {
          id: 'default',
          extends: 'faber@fractary-faber:core',
          context: {
            global: 'Default global',
            phases: {
              build: 'Default build',
              evaluate: 'Default evaluate',
            },
            steps: {
              'default-step': 'Default step context',
            },
          },
        });
      });

      it('should accumulate global context from all ancestors (grandparent → parent → child)', async () => {
        createWorkflow('project', 'grandchild', {
          id: 'grandchild',
          extends: 'faber@fractary-faber:default',
          context: {
            global: 'Grandchild global',
          },
        });

        const resolved = await resolver.resolveWorkflow('grandchild');

        expect(resolved.context?.global).toBe('Core global\n\nDefault global\n\nGrandchild global');
      });

      it('should accumulate phase context through inheritance chain', async () => {
        createWorkflow('project', 'grandchild-phase', {
          id: 'grandchild-phase',
          extends: 'faber@fractary-faber:default',
          context: {
            phases: {
              build: 'Grandchild build',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('grandchild-phase');

        // Build: Core → Default → Grandchild
        expect(resolved.context?.phases?.build).toBe(
          'Core build\n\nDefault build\n\nGrandchild build'
        );
        // Frame: Core only
        expect(resolved.context?.phases?.frame).toBe('Core frame');
        // Evaluate: Default only
        expect(resolved.context?.phases?.evaluate).toBe('Default evaluate');
      });

      it('should resolve step contexts with proper override chain', async () => {
        createWorkflow('project', 'grandchild-step', {
          id: 'grandchild-step',
          extends: 'faber@fractary-faber:default',
          context: {
            steps: {
              'core-step': 'Grandchild overrides core step',
              'grandchild-step': 'New grandchild step',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('grandchild-step');

        // core-step: grandchild overrides
        expect(resolved.context?.steps?.['core-step']).toBe('Grandchild overrides core step');
        // default-step: from default
        expect(resolved.context?.steps?.['default-step']).toBe('Default step context');
        // grandchild-step: from grandchild
        expect(resolved.context?.steps?.['grandchild-step']).toBe('New grandchild step');
      });

      it('should preserve inheritance chain in resolved workflow', async () => {
        createWorkflow('project', 'grandchild-chain', {
          id: 'grandchild-chain',
          extends: 'faber@fractary-faber:default',
        });

        const resolved = await resolver.resolveWorkflow('grandchild-chain');

        expect(resolved.inheritance_chain).toEqual([
          'grandchild-chain',
          'faber@fractary-faber:default',
          'faber@fractary-faber:core',
        ]);
      });
    });

    describe('Edge Cases', () => {
      it('should handle empty context object gracefully', async () => {
        createWorkflow('project', 'empty-context', {
          id: 'empty-context',
          context: {},
        });

        const resolved = await resolver.resolveWorkflow('empty-context');

        expect(resolved.context).toBeUndefined();
      });

      it('should handle empty string context values', async () => {
        createWorkflow('project', 'empty-string', {
          id: 'empty-string',
          context: {
            global: '',
            phases: {
              build: '',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('empty-string');

        // Empty strings should not create context
        expect(resolved.context).toBeUndefined();
      });

      it('should handle context with only whitespace', async () => {
        createWorkflow('project', 'whitespace-context', {
          id: 'whitespace-context',
          context: {
            global: '  ',
          },
        });

        const resolved = await resolver.resolveWorkflow('whitespace-context');

        // Whitespace is still a value (preserved)
        expect(resolved.context?.global).toBe('  ');
      });

      it('should handle special characters in context', async () => {
        const specialChars = 'Use patterns from docs/GUIDE.md. Key: "value" & \'other\'';
        createWorkflow('project', 'special-chars', {
          id: 'special-chars',
          context: {
            global: specialChars,
          },
        });

        const resolved = await resolver.resolveWorkflow('special-chars');

        expect(resolved.context?.global).toBe(specialChars);
      });

      it('should handle multiline context strings', async () => {
        const multiline = 'Line 1\nLine 2\n\nLine 4';
        createWorkflow('project', 'multiline', {
          id: 'multiline',
          context: {
            global: multiline,
          },
        });

        const resolved = await resolver.resolveWorkflow('multiline');

        expect(resolved.context?.global).toBe(multiline);
      });

      it('should handle all five phases in context', async () => {
        createWorkflow('project', 'all-phases', {
          id: 'all-phases',
          context: {
            phases: {
              frame: 'Frame context',
              architect: 'Architect context',
              build: 'Build context',
              evaluate: 'Evaluate context',
              release: 'Release context',
            },
          },
        });

        const resolved = await resolver.resolveWorkflow('all-phases');

        expect(resolved.context?.phases?.frame).toBe('Frame context');
        expect(resolved.context?.phases?.architect).toBe('Architect context');
        expect(resolved.context?.phases?.build).toBe('Build context');
        expect(resolved.context?.phases?.evaluate).toBe('Evaluate context');
        expect(resolved.context?.phases?.release).toBe('Release context');
      });
    });

    describe('Backward Compatibility', () => {
      it('should work with workflows that have no context field', async () => {
        createWorkflow('fractary-faber', 'legacy', {
          id: 'legacy',
          description: 'Legacy workflow without context',
        });

        createWorkflow('project', 'extends-legacy', {
          id: 'extends-legacy',
          extends: 'faber@fractary-faber:legacy',
          context: {
            global: 'New context on child',
          },
        });

        const resolved = await resolver.resolveWorkflow('extends-legacy');

        expect(resolved.context?.global).toBe('New context on child');
        expect(resolved.inheritance_chain).toEqual(['extends-legacy', 'faber@fractary-faber:legacy']);
      });

      it('should preserve other workflow properties alongside context', async () => {
        createWorkflow('project', 'full-workflow', {
          id: 'full-workflow',
          description: 'Full workflow with all features',
          asset_type: 'software-feature',
          context: {
            global: 'Context value',
          },
          autonomy: {
            level: 'autonomous',
          },
        });

        const resolved = await resolver.resolveWorkflow('full-workflow');

        expect(resolved.id).toBe('full-workflow');
        expect(resolved.description).toBe('Full workflow with all features');
        expect(resolved.autonomy?.level).toBe('autonomous');
        expect(resolved.context?.global).toBe('Context value');
      });
    });
  });

  describe('Basic Workflow Resolution', () => {
    it('should resolve a simple workflow without inheritance', async () => {
      createWorkflow('project', 'simple', {
        id: 'simple',
        description: 'Simple workflow',
      });

      const resolved = await resolver.resolveWorkflow('simple');

      expect(resolved.id).toBe('simple');
      expect(resolved.description).toBe('Simple workflow');
      expect(resolved.inheritance_chain).toEqual(['simple']);
    });

    it('should throw WorkflowNotFoundError for non-existent workflow', async () => {
      await expect(resolver.resolveWorkflow('non-existent')).rejects.toThrow(WorkflowNotFoundError);
    });

    it('should clear cache correctly', async () => {
      createWorkflow('project', 'cached', {
        id: 'cached',
        description: 'First version',
      });

      // First resolution
      const first = await resolver.resolveWorkflow('cached');
      expect(first.description).toBe('First version');

      // Update the file
      createWorkflow('project', 'cached', {
        id: 'cached',
        description: 'Second version',
      });

      // Without clearing cache, should get old version
      const stillCached = await resolver.resolveWorkflow('cached');
      expect(stillCached.description).toBe('First version');

      // Clear cache and resolve again
      resolver.clearCache();
      const fresh = await resolver.resolveWorkflow('cached');
      expect(fresh.description).toBe('Second version');
    });
  });

  describe('Flexible Reference Formats', () => {
    /**
     * Helper to create a workflow in explicit plugin@marketplace format
     */
    function createExplicitWorkflow(
      marketplace: string,
      plugin: string,
      name: string,
      config: Partial<WorkflowFileConfig>
    ): void {
      const basePath = path.join(
        marketplaceRoot,
        marketplace,
        'plugins',
        plugin,
        '.fractary/faber/workflows'
      );
      fs.mkdirSync(basePath, { recursive: true });

      const fullConfig: WorkflowFileConfig = {
        id: config.id || name,
        phases: config.phases || {
          frame: { enabled: true },
          architect: { enabled: true },
          build: { enabled: true },
          evaluate: { enabled: true },
          release: { enabled: true },
        },
        autonomy: config.autonomy || { level: 'guarded' },
        ...config,
      };

      fs.writeFileSync(path.join(basePath, `${name}.json`), JSON.stringify(fullConfig, null, 2));
    }

    /**
     * Helper to create a workflow in a single-plugin marketplace layout, where the
     * plugin is published at the marketplace repo root (Claude marketplace.json
     * "source": "./") with no plugins/<plugin>/ tier:
     *   <marketplaceRoot>/<marketplace>/.fractary/faber/workflows/<name>.json
     */
    function createSinglePluginWorkflow(
      marketplace: string,
      name: string,
      config: Partial<WorkflowFileConfig>
    ): void {
      const basePath = path.join(marketplaceRoot, marketplace, '.fractary/faber/workflows');
      fs.mkdirSync(basePath, { recursive: true });

      const fullConfig: WorkflowFileConfig = {
        id: config.id || name,
        phases: config.phases || {
          frame: { enabled: true },
          architect: { enabled: true },
          build: { enabled: true },
          evaluate: { enabled: true },
          release: { enabled: true },
        },
        autonomy: config.autonomy || { level: 'guarded' },
        ...config,
      };

      fs.writeFileSync(path.join(basePath, `${name}.json`), JSON.stringify(fullConfig, null, 2));
    }

    describe('Explicit plugin@marketplace:workflow Format', () => {
      it('should resolve explicit format: faber@fractary-faber:default', async () => {
        createExplicitWorkflow('fractary-faber', 'faber', 'default', {
          id: 'default',
          description: 'Default workflow from explicit format',
        });

        const resolved = await resolver.resolveWorkflow('faber@fractary-faber:default');

        expect(resolved.id).toBe('default');
        expect(resolved.description).toBe('Default workflow from explicit format');
        expect(resolved.inheritance_chain).toEqual(['faber@fractary-faber:default']);
      });

      it('should resolve explicit format with different marketplace', async () => {
        createExplicitWorkflow('fractary-faber-software', 'faber-software', 'software-development', {
          id: 'software-development',
          description: 'Software development workflow',
        });

        const resolved = await resolver.resolveWorkflow(
          'faber-software@fractary-faber-software:software-development'
        );

        expect(resolved.id).toBe('software-development');
        expect(resolved.description).toBe('Software development workflow');
      });

      it('should support inheritance with explicit format', async () => {
        // Create parent in explicit format
        createExplicitWorkflow('fractary-faber', 'faber', 'core', {
          id: 'core',
          description: 'Core workflow',
          context: {
            global: 'Core global context',
          },
        });

        // Create child extending parent using explicit format
        createWorkflow('project', 'my-workflow', {
          id: 'my-workflow',
          extends: 'faber@fractary-faber:core',
          description: 'My custom workflow',
          context: {
            global: 'My custom context',
          },
        });

        const resolved = await resolver.resolveWorkflow('my-workflow');

        expect(resolved.id).toBe('my-workflow');
        expect(resolved.inheritance_chain).toEqual(['my-workflow', 'faber@fractary-faber:core']);
        expect(resolved.context?.global).toBe('Core global context\n\nMy custom context');
      });

      it('should throw WorkflowNotFoundError for non-existent explicit reference', async () => {
        await expect(
          resolver.resolveWorkflow('nonexistent@nonexistent-marketplace:workflow')
        ).rejects.toThrow(WorkflowNotFoundError);
      });

      // Regression for #228: single-plugin marketplaces ship the plugin at the
      // marketplace repo root (no plugins/<plugin>/ tier), so resolution must
      // also try the bare <marketplace> checkout dir.
      it('should resolve explicit format from a single-plugin marketplace (plugin at repo root)', async () => {
        createSinglePluginWorkflow('corthos-corthography', 'template-render', {
          id: 'template-render',
          description: 'Template render workflow from single-plugin marketplace',
        });

        const resolved = await resolver.resolveWorkflow(
          'corthos-corthography@corthos-corthography:template-render'
        );

        expect(resolved.id).toBe('template-render');
        expect(resolved.description).toBe(
          'Template render workflow from single-plugin marketplace'
        );
        expect(resolved.inheritance_chain).toEqual([
          'corthos-corthography@corthos-corthography:template-render',
        ]);
      });

      it('should support inheritance from a single-plugin marketplace parent', async () => {
        createSinglePluginWorkflow('corthos-corthography', 'template-render', {
          id: 'template-render',
          description: 'Parent workflow',
          context: {
            global: 'Parent global context',
          },
        });

        createWorkflow('project', 'my-render', {
          id: 'my-render',
          extends: 'corthos-corthography@corthos-corthography:template-render',
          description: 'My custom render workflow',
          context: {
            global: 'My custom context',
          },
        });

        const resolved = await resolver.resolveWorkflow('my-render');

        expect(resolved.id).toBe('my-render');
        expect(resolved.inheritance_chain).toEqual([
          'my-render',
          'corthos-corthography@corthos-corthography:template-render',
        ]);
        expect(resolved.context?.global).toBe('Parent global context\n\nMy custom context');
      });

      // Guard that the new bare-root candidates didn't shadow monorepo resolution.
      it('should still resolve monorepo-layout marketplaces (plugins/<plugin>/ tier)', async () => {
        createExplicitWorkflow('fractary-faber', 'faber', 'monorepo-wf', {
          id: 'monorepo-wf',
          description: 'Monorepo workflow',
        });

        const resolved = await resolver.resolveWorkflow('faber@fractary-faber:monorepo-wf');

        expect(resolved.id).toBe('monorepo-wf');
        expect(resolved.description).toBe('Monorepo workflow');
      });

      it('should resolve explicit format from a plugin directory named <plugin> before an installed copy', async () => {
        createExplicitWorkflow('fractary-faber-code', 'faber-code', 'default', {
          id: 'default',
          description: 'Installed copy',
        });
        // The copy under test, such as an eval's pack, in a checkout of its own
        const pluginDir = path.join(testDir, 'checkout', 'plugins', 'faber-code');
        fs.mkdirSync(path.join(pluginDir, '.fractary/faber/workflows'), { recursive: true });
        fs.writeFileSync(
          path.join(pluginDir, '.fractary/faber/workflows', 'default.json'),
          JSON.stringify({ id: 'default', description: 'Copy under test', phases: { build: { enabled: true } } })
        );

        const fromPluginDirs = new WorkflowResolver({
          marketplaceRoot,
          projectRoot,
          pluginDirs: [path.join(testDir, 'checkout', 'plugins', 'faber-cloud'), pluginDir],
        });

        expect((await fromPluginDirs.resolveWorkflow('faber-code@fractary-faber-code:default')).description).toBe(
          'Copy under test'
        );
        expect((await resolver.resolveWorkflow('faber-code@fractary-faber-code:default')).description).toBe(
          'Installed copy'
        );
      });
    });

    describe('Project-local Format', () => {
      it('should resolve project-local workflow by name only', async () => {
        createWorkflow('project', 'my-local-workflow', {
          id: 'my-local-workflow',
          description: 'Project local workflow',
        });

        const resolved = await resolver.resolveWorkflow('my-local-workflow');

        expect(resolved.id).toBe('my-local-workflow');
        expect(resolved.description).toBe('Project local workflow');
      });

      it('should fallback to plugin defaults for project-local format', async () => {
        // Create workflow in plugin defaults (simulating fallback path)
        createWorkflow('fractary-faber', 'default-fallback', {
          id: 'default-fallback',
          description: 'Fallback workflow from plugin',
        });

        const resolved = await resolver.resolveWorkflow('default-fallback');

        expect(resolved.id).toBe('default-fallback');
        expect(resolved.description).toBe('Fallback workflow from plugin');
      });
    });

    describe('URL Format', () => {
      it('should recognize url: prefix as URL reference', async () => {
        // URL format is detected by the resolver but requires network fetch
        // We test that it throws the appropriate error for an invalid URL
        await expect(
          resolver.resolveWorkflow('url:https://example.com/nonexistent-workflow.json')
        ).rejects.toThrow();
      });
    });

    describe('Path Security', () => {
      it('should reject path traversal in explicit format plugin name', async () => {
        await expect(
          resolver.resolveWorkflow('../../../etc/passwd@marketplace:workflow')
        ).rejects.toThrow(/path traversal/);
      });

      it('should reject path traversal in explicit format marketplace name', async () => {
        await expect(
          resolver.resolveWorkflow('plugin@../../../etc:workflow')
        ).rejects.toThrow(/path traversal/);
      });

      it('should reject path traversal in explicit format workflow name', async () => {
        await expect(
          resolver.resolveWorkflow('plugin@marketplace:../../../etc/passwd')
        ).rejects.toThrow(/path traversal/);
      });

      it('should reject path traversal in project-local format', async () => {
        await expect(
          resolver.resolveWorkflow('../../../etc/passwd')
        ).rejects.toThrow(/path traversal/);
      });
    });

    describe('SSRF Security', () => {
      it('should reject HTTP URLs (only HTTPS allowed)', async () => {
        await expect(
          resolver.resolveWorkflow('url:http://example.com/workflow.json')
        ).rejects.toThrow(SSRFError);
        await expect(
          resolver.resolveWorkflow('url:http://example.com/workflow.json')
        ).rejects.toThrow(/not allowed.*HTTPS/i);
      });

      it('should reject file:// URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:file:///etc/passwd')
        ).rejects.toThrow(SSRFError);
      });

      it('should reject data: URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:data:application/json,{"id":"test"}')
        ).rejects.toThrow(SSRFError);
      });

      it('should reject localhost URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:https://localhost/workflow.json')
        ).rejects.toThrow(SSRFError);
        await expect(
          resolver.resolveWorkflow('url:https://localhost/workflow.json')
        ).rejects.toThrow(/[Ll]ocalhost/);
      });

      it('should reject localhost.localdomain URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:https://localhost.localdomain/workflow.json')
        ).rejects.toThrow(SSRFError);
      });

      it('should reject .local domain URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:https://internal.local/workflow.json')
        ).rejects.toThrow(SSRFError);
      });

      it('should reject .localhost subdomain URLs', async () => {
        await expect(
          resolver.resolveWorkflow('url:https://evil.localhost/workflow.json')
        ).rejects.toThrow(SSRFError);
      });

      it('should reject invalid URL format', async () => {
        await expect(
          resolver.resolveWorkflow('url:not-a-valid-url')
        ).rejects.toThrow(SSRFError);
        await expect(
          resolver.resolveWorkflow('url:not-a-valid-url')
        ).rejects.toThrow(/[Ii]nvalid URL/);
      });

      // Note: Testing actual private IP blocking requires DNS resolution,
      // which is difficult to mock in unit tests. The following tests verify
      // that the URL validation catches common attack patterns.

      it('should block AWS metadata endpoint hostnames', async () => {
        // AWS metadata endpoint typically requires resolution to 169.254.169.254
        // This test verifies the hostname-based protection
        await expect(
          resolver.resolveWorkflow('url:https://169.254.169.254/latest/meta-data/')
        ).rejects.toThrow();
      });
    });
  });

  describe('Phase enabled Inheritance', () => {
    it('should inherit enabled:false from ancestor when child does not declare the phase', async () => {
      // Ancestor (plugin) disables architect and build
      createWorkflow('fractary-faber', 'ingest-base', {
        id: 'ingest-base',
        phases: {
          architect: { enabled: false },
          build: { enabled: false },
          evaluate: { enabled: true },
          release: { enabled: true },
        },
      });

      // Child (project-local) only adds a release step, no architect/build declaration
      createWorkflow('project', 'ingest-operate', {
        id: 'ingest-operate',
        extends: 'faber@fractary-faber:ingest-base',
        phases: {
          release: { steps: [{ id: 'deploy', name: 'Deploy', prompt: 'Deploy the artifact' }] },
        },
      });

      const resolved = await resolver.resolveWorkflow('ingest-operate');

      expect(resolved.phases.architect.enabled).toBe(false);
      expect(resolved.phases.build.enabled).toBe(false);
      expect(resolved.phases.evaluate.enabled).toBe(true);
      expect(resolved.phases.release.enabled).toBe(true);
    });

    it('should allow child to re-enable a phase that ancestor disabled', async () => {
      createWorkflow('fractary-faber', 'plugin-disabled', {
        id: 'plugin-disabled',
        phases: {
          architect: { enabled: false },
          build: { enabled: true },
          evaluate: { enabled: true },
          release: { enabled: true },
        },
      });

      createWorkflow('project', 'project-reenabled', {
        id: 'project-reenabled',
        extends: 'faber@fractary-faber:plugin-disabled',
        phases: {
          architect: { enabled: true },
        },
      });

      const resolved = await resolver.resolveWorkflow('project-reenabled');

      expect(resolved.phases.architect.enabled).toBe(true);
    });

    it('should inherit enabled:false through a three-level chain', async () => {
      // Core enables everything
      createWorkflow('fractary-faber', 'core-all-on', {
        id: 'core-all-on',
        phases: {
          architect: { enabled: true },
          build: { enabled: true },
          evaluate: { enabled: true },
          release: { enabled: true },
        },
      });

      // Plugin extends core, disables architect
      createWorkflow('fractary-faber', 'plugin-no-architect', {
        id: 'plugin-no-architect',
        extends: 'faber@fractary-faber:core-all-on',
        phases: {
          architect: { enabled: false },
        },
      });

      // Project-local extends plugin, silent on architect
      createWorkflow('project', 'project-silent', {
        id: 'project-silent',
        extends: 'faber@fractary-faber:plugin-no-architect',
        phases: {
          release: { steps: [{ id: 'deploy', name: 'Deploy', prompt: 'Deploy the artifact' }] },
        },
      });

      const resolved = await resolver.resolveWorkflow('project-silent');

      expect(resolved.phases.architect.enabled).toBe(false);
      expect(resolved.phases.build.enabled).toBe(true);
    });

    it('should default enabled to true when no workflow in chain declares it', async () => {
      // Neither ancestor nor child declares enabled
      createWorkflow('fractary-faber', 'no-enabled-flag', {
        id: 'no-enabled-flag',
        phases: {
          architect: { steps: [{ id: 'spec', name: 'Generate spec', prompt: 'Generate the architecture spec' }] },
        },
      });

      createWorkflow('project', 'child-no-enabled', {
        id: 'child-no-enabled',
        extends: 'faber@fractary-faber:no-enabled-flag',
        phases: {
          release: { steps: [{ id: 'deploy', name: 'Deploy', prompt: 'Deploy the artifact' }] },
        },
      });

      const resolved = await resolver.resolveWorkflow('child-no-enabled');

      expect(resolved.phases.architect.enabled).toBe(true);
    });
  });

  describe('Phase steps Inheritance', () => {
    it('should use child steps when child defines them (2-tier)', async () => {
      createWorkflow('fractary-faber', 'base-2tier-child-wins', {
        id: 'base-2tier-child-wins',
        phases: {
          evaluate: {
            enabled: true,
            steps: [{ id: 'base-step', name: 'Base step', prompt: 'base' }],
          },
        },
      });

      createWorkflow('project', 'child-2tier-wins', {
        id: 'child-2tier-wins',
        extends: 'faber@fractary-faber:base-2tier-child-wins',
        phases: {
          evaluate: {
            steps: [{ id: 'child-step', name: 'Child step', prompt: 'child' }],
          },
        },
      });

      const resolved = await resolver.resolveWorkflow('child-2tier-wins');

      expect(resolved.phases.evaluate.steps.map((s) => s.id)).toEqual(['child-step']);
    });

    it('should surface ancestor steps when child is silent (2-tier)', async () => {
      createWorkflow('fractary-faber', 'base-2tier-silent', {
        id: 'base-2tier-silent',
        phases: {
          evaluate: {
            enabled: true,
            steps: [
              { id: 'base-a', name: 'Base A', prompt: 'a' },
              { id: 'base-b', name: 'Base B', prompt: 'b' },
            ],
          },
        },
      });

      createWorkflow('project', 'child-2tier-silent', {
        id: 'child-2tier-silent',
        extends: 'faber@fractary-faber:base-2tier-silent',
        phases: {
          release: { enabled: true },
        },
      });

      const resolved = await resolver.resolveWorkflow('child-2tier-silent');

      expect(resolved.phases.evaluate.steps.map((s) => s.id)).toEqual(['base-a', 'base-b']);
      expect(resolved.phases.evaluate.steps.every((s) => s.position === 'step')).toBe(true);
      expect(
        resolved.phases.evaluate.steps.every((s) => s.source === 'faber@fractary-faber:base-2tier-silent')
      ).toBe(true);
    });

    it('should surface middle-layer steps when child is silent (3-tier)', async () => {
      // Reproduces issue #221: child -> middle -> base, middle defines `steps`,
      // child is silent on this phase. Middle's steps must surface.
      createWorkflow('fractary-faber', 'base-3tier', {
        id: 'base-3tier',
        phases: {
          evaluate: {
            enabled: true,
            pre_steps: [{ id: 'base-pre', name: 'Base pre', prompt: 'base pre' }],
          },
        },
      });

      createWorkflow('fractary-faber', 'middle-3tier', {
        id: 'middle-3tier',
        extends: 'faber@fractary-faber:base-3tier',
        phases: {
          evaluate: {
            enabled: true,
            steps: [
              { id: 'middle-execute', name: 'Middle execute', prompt: 'run domain operation' },
              { id: 'middle-validate', name: 'Middle validate', prompt: 'validate domain result' },
            ],
          },
        },
      });

      createWorkflow('project', 'project-3tier', {
        id: 'project-3tier',
        extends: 'faber@fractary-faber:middle-3tier',
        phases: {
          release: {
            steps: [{ id: 'project-deploy', name: 'Project deploy', prompt: 'deploy' }],
          },
        },
      });

      const resolved = await resolver.resolveWorkflow('project-3tier');

      // pre_steps accumulate; main steps come from nearest ancestor that defines steps (middle)
      const evaluate = resolved.phases.evaluate;
      const preIds = evaluate.steps.filter((s) => s.position === 'pre_step').map((s) => s.id);
      const mainSteps = evaluate.steps.filter((s) => s.position === 'step');

      expect(preIds).toEqual(['base-pre']);
      expect(mainSteps.map((s) => s.id)).toEqual(['middle-execute', 'middle-validate']);
      expect(mainSteps.every((s) => s.source === 'faber@fractary-faber:middle-3tier')).toBe(true);
    });

    it('should let child shadow middle steps when child defines its own (3-tier)', async () => {
      createWorkflow('fractary-faber', 'base-3tier-shadow', {
        id: 'base-3tier-shadow',
        phases: { evaluate: { enabled: true } },
      });

      createWorkflow('fractary-faber', 'middle-3tier-shadow', {
        id: 'middle-3tier-shadow',
        extends: 'faber@fractary-faber:base-3tier-shadow',
        phases: {
          evaluate: {
            steps: [{ id: 'middle-step', name: 'Middle', prompt: 'middle' }],
          },
        },
      });

      createWorkflow('project', 'project-3tier-shadow', {
        id: 'project-3tier-shadow',
        extends: 'faber@fractary-faber:middle-3tier-shadow',
        phases: {
          evaluate: {
            steps: [{ id: 'child-step', name: 'Child', prompt: 'child' }],
          },
        },
      });

      const resolved = await resolver.resolveWorkflow('project-3tier-shadow');

      const mainSteps = resolved.phases.evaluate.steps.filter((s) => s.position === 'step');
      expect(mainSteps.map((s) => s.id)).toEqual(['child-step']);
      expect(mainSteps[0].source).toBe('project-3tier-shadow');
    });

    it('should surface root steps when child and middle are both silent (3-tier)', async () => {
      createWorkflow('fractary-faber', 'base-3tier-root', {
        id: 'base-3tier-root',
        phases: {
          evaluate: {
            enabled: true,
            steps: [{ id: 'root-only', name: 'Root only', prompt: 'root' }],
          },
        },
      });

      createWorkflow('fractary-faber', 'middle-3tier-root', {
        id: 'middle-3tier-root',
        extends: 'faber@fractary-faber:base-3tier-root',
        phases: { evaluate: { enabled: true } },
      });

      createWorkflow('project', 'project-3tier-root', {
        id: 'project-3tier-root',
        extends: 'faber@fractary-faber:middle-3tier-root',
        phases: { release: { enabled: true } },
      });

      const resolved = await resolver.resolveWorkflow('project-3tier-root');

      const mainSteps = resolved.phases.evaluate.steps.filter((s) => s.position === 'step');
      expect(mainSteps.map((s) => s.id)).toEqual(['root-only']);
      expect(mainSteps[0].source).toBe('faber@fractary-faber:base-3tier-root');
    });

    it('should treat an explicit empty steps array as shadowing ancestor steps', async () => {
      // phase.steps === [] means "child has explicitly no steps". The child
      // defines `steps`, so the nearest-wins rule picks [] and ancestor steps
      // are suppressed. This matches the intent of shadow semantics.
      createWorkflow('fractary-faber', 'base-empty-shadow', {
        id: 'base-empty-shadow',
        phases: {
          evaluate: {
            enabled: true,
            steps: [{ id: 'base-step', name: 'Base', prompt: 'base' }],
          },
        },
      });

      createWorkflow('project', 'child-empty-shadow', {
        id: 'child-empty-shadow',
        extends: 'faber@fractary-faber:base-empty-shadow',
        phases: {
          evaluate: { steps: [] },
        },
      });

      const resolved = await resolver.resolveWorkflow('child-empty-shadow');

      const mainSteps = resolved.phases.evaluate.steps.filter((s) => s.position === 'step');
      expect(mainSteps).toEqual([]);
    });
  });

  describe('The form of IDs', () => {
    const step = (id: string): { id: string; name: string; prompt: string } => ({ id, name: 'N', prompt: 'p' });

    it.each(['Run-Tests', 'run_tests', 'run.tests', 'run tests', '1-test', '-test', '', 'test\n', '<b>test</b>'])(
      'refuses the step ID %j, and names its place only',
      async (id) => {
        createWorkflow('project', 'odd-step', {
          id: 'odd-step',
          phases: { build: { steps: [step('compile'), step(id)] } },
        });

        const error = await resolver.resolveWorkflow('odd-step').catch((e: Error) => e);

        expect(error).toMatchObject({
          name: 'InvalidStepIdError',
          message:
            'Invalid step IDs found: step 2 of build.steps in workflow odd-step. ' +
            'A step ID starts with a lower-case letter and holds only lower-case letters, digits and hyphens, such as run-tests',
        });
      }
    );

    it('names every place, also in an inherited workflow and a disabled phase, and refuses a missing ID', async () => {
      createWorkflow('fractary-faber', 'odd-base', {
        id: 'odd-base',
        phases: { build: { pre_steps: [step('fine'), step('Not Fine')] } },
      });
      createWorkflow('project', 'odd-child', {
        id: 'odd-child',
        extends: 'faber@fractary-faber:odd-base',
        phases: {
          build: { steps: [{ name: 'N', prompt: 'p' } as never] },
          release: { enabled: false, post_steps: [step('Ship It'), step('Ship It')] },
        },
      });

      await expect(resolver.resolveWorkflow('odd-child')).rejects.toThrow(
        'Invalid step IDs found: step 2 of build.pre_steps in workflow faber@fractary-faber:odd-base, ' +
        'step 1 of build.steps in workflow odd-child, step 1 of release.post_steps in workflow odd-child, ' +
        'step 2 of release.post_steps in workflow odd-child. '
      );
    });

    it('allows a step ID outside the form that the workflow skips', async () => {
      createWorkflow('project', 'skips-odd', {
        id: 'skips-odd',
        skip_steps: ['Not Fine'],
        phases: { build: { steps: [step('fine'), step('Not Fine')] } },
      });
      const resolved = await resolver.resolveWorkflow('skips-odd');
      expect(resolved.phases.build.steps.map((s) => s.id)).toEqual(['fine']);
    });

    it.each(['My flow', 'my_flow', '../flow', '', 'a'.repeat(201)])('refuses the workflow ID %j', async (id) => {
      createWorkflow('project', 'odd-id', { id });
      await expect(resolver.resolveWorkflow('odd-id')).rejects.toMatchObject({
        name: 'InvalidWorkflowError',
        message: expect.stringContaining('Invalid workflow odd-id: its "id" is not in the form'),
      });
    });

    it.each(['flow', 'widgets@acme-widgets:flow', undefined])('allows the workflow ID %j', async (id) => {
      createWorkflow('project', 'fine-id', { id });
      expect((await resolver.resolveWorkflow('fine-id')).id).toBe(id);
    });
  });

  describe('Phase max_retries', () => {
    it('carries max_retries for any phase, and defaults evaluate to 3', async () => {
      createWorkflow('project', 'retries', {
        id: 'retries',
        phases: {
          frame: { enabled: true },
          architect: { enabled: true },
          build: { enabled: true, max_retries: 2 },
          evaluate: { enabled: true },
          release: { enabled: true, max_retries: 0 },
        },
      });

      const resolved = await resolver.resolveWorkflow('retries');

      expect(resolved.phases.frame.max_retries).toBeUndefined();
      expect(resolved.phases.build.max_retries).toBe(2);
      expect(resolved.phases.evaluate.max_retries).toBe(3);
      expect(resolved.phases.release.max_retries).toBe(0);
    });
  });

  describe('Inherited settings', () => {
    const basePhases = {
      frame: { enabled: true },
      architect: { enabled: true },
      build: { enabled: true, result_handling: { on_failure: '/fractary-faber-workflow-debug' } },
      evaluate: { enabled: true, max_retries: 2 },
      release: { enabled: true, require_approval: true },
    };

    beforeEach(() => {
      createWorkflow('fractary-faber', 'gated-base', {
        id: 'gated-base',
        phases: basePhases,
        autonomy: {
          level: 'guarded',
          pause_before_release: true,
          require_approval_for: ['release-merge'],
        },
        result_handling: { on_warning: 'continue', on_failure: '/fractary-faber-workflow-debug' },
      });
    });

    it('inherits approval gates, retries and handlers when the child sets none', async () => {
      createWorkflow('project', 'silent-child', {
        id: 'silent-child',
        extends: 'faber@fractary-faber:gated-base',
        phases: {},
        autonomy: undefined,
      });

      const resolved = await resolver.resolveWorkflow('silent-child');

      expect(resolved.autonomy).toEqual({
        level: 'guarded',
        pause_before_release: true,
        require_approval_for: ['release-merge'],
      });
      expect(resolved.result_handling).toEqual({ on_warning: 'continue', on_failure: '/fractary-faber-workflow-debug' });
      expect(resolved.phases.release.require_approval).toBe(true);
      expect(resolved.phases.evaluate.max_retries).toBe(2);
      expect(resolved.phases.build.result_handling).toEqual({ on_failure: '/fractary-faber-workflow-debug' });
    });

    it('adds the child\'s approval gates to the inherited ones', async () => {
      createWorkflow('project', 'gating-child', {
        id: 'gating-child',
        extends: 'faber@fractary-faber:gated-base',
        phases: {},
        autonomy: { level: 'autonomous', require_approval_for: ['release-deploy', 'release-merge'] },
      });

      const resolved = await resolver.resolveWorkflow('gating-child');

      expect(resolved.autonomy?.require_approval_for).toEqual(['release-merge', 'release-deploy']);
      expect(resolved.autonomy?.level).toBe('autonomous');
      expect(resolved.autonomy?.pause_before_release).toBe(true);
    });

    it('lets the child override a single setting and keeps the rest', async () => {
      createWorkflow('project', 'overriding-child', {
        id: 'overriding-child',
        extends: 'faber@fractary-faber:gated-base',
        phases: {
          release: { require_approval: false },
          evaluate: { max_retries: 0 },
        },
        autonomy: { level: 'guarded', pause_before_release: false },
        result_handling: { on_failure: 'stop' },
      });

      const resolved = await resolver.resolveWorkflow('overriding-child');

      expect(resolved.autonomy?.pause_before_release).toBe(false);
      expect(resolved.autonomy?.require_approval_for).toEqual(['release-merge']);
      expect(resolved.result_handling).toEqual({ on_warning: 'continue', on_failure: 'stop' });
      expect(resolved.phases.release.require_approval).toBe(false);
      expect(resolved.phases.evaluate.max_retries).toBe(0);
    });

    it('inherits runtime defaults field by field', async () => {
      createWorkflow('fractary-faber', 'runtime-base', {
        id: 'runtime-base',
        prompt: 'Base mission',
        defaults: { model: 'base-model', max_turns: 30, permission_mode: 'dontAsk' },
        phase_defaults: {
          build: { prompt: 'Build guidance', allowed_tools: ['Bash(npm test *)'] },
          evaluate: { permission_mode: 'plan' },
        },
      });
      createWorkflow('project', 'runtime-child', {
        id: 'runtime-child',
        extends: 'faber@fractary-faber:runtime-base',
        phases: {},
        defaults: { model: 'child-model' },
        phase_defaults: { build: { max_turns: 10 } },
      });

      const resolved = await resolver.resolveWorkflow('runtime-child');

      expect(resolved.prompt).toBe('Base mission');
      expect(resolved.defaults).toEqual({ model: 'child-model', max_turns: 30, permission_mode: 'dontAsk' });
      expect(resolved.phase_defaults).toEqual({
        build: { prompt: 'Build guidance', allowed_tools: ['Bash(npm test *)'], max_turns: 10 },
        evaluate: { permission_mode: 'plan' },
      });
    });
  });
});
