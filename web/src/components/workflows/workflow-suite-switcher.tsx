"use client";

import { Button } from "antd";
import { Layers3, Sparkles } from "lucide-react";
import { useState } from "react";

import { CreativeWorkflowWorkspace, type WorkflowExternalTaskFailure, type WorkflowExternalTaskStart, type WorkflowExternalTaskSuccess } from "./creative-workflow-workspace";
import { EcommerceSuiteWorkspace } from "./ecommerce-suite-workspace";

type CreativeProps = {
    embedded?: boolean;
    hideTaskList?: boolean;
    onGenerationLogSaved?: () => void;
    onWorkflowTaskStarted?: (task: WorkflowExternalTaskStart) => void;
    onWorkflowTaskSuccess?: (task: WorkflowExternalTaskSuccess) => void;
    onWorkflowTaskFailure?: (task: WorkflowExternalTaskFailure) => void;
};

export function WorkflowSuiteSwitcher({ initialTab = "creative", creativeProps = {}, embedded = false }: { initialTab?: "creative" | "ecommerce"; creativeProps?: CreativeProps; embedded?: boolean }) {
    const [tab, setTab] = useState<"creative" | "ecommerce">(initialTab);
    return (
        <div className="flex h-full min-h-0 flex-col overflow-hidden bg-stone-50 text-stone-950 dark:bg-stone-950 dark:text-stone-50">
            <div className="flex shrink-0 items-center gap-2 border-b border-stone-200 bg-white px-4 py-2 dark:border-stone-800 dark:bg-stone-900">
                <Button size="small" type={tab === "creative" ? "primary" : "default"} icon={<Layers3 className="size-3.5" />} onClick={() => setTab("creative")}>
                    创作工作流
                </Button>
                <Button size="small" type={tab === "ecommerce" ? "primary" : "default"} icon={<Sparkles className="size-3.5" />} onClick={() => setTab("ecommerce")}>
                    电商套图
                </Button>
                <span className="ml-auto hidden text-xs text-stone-500 dark:text-stone-400 sm:inline">创作工作流与电商套图共用现有生图历史、素材与收费链路</span>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
                <div className={tab === "creative" ? "h-full min-h-0" : "hidden"}>
                    <CreativeWorkflowWorkspace {...creativeProps} embedded={embedded || creativeProps.embedded} />
                </div>
                <div className={tab === "ecommerce" ? "h-full min-h-0" : "hidden"}>
                    <EcommerceSuiteWorkspace embedded={embedded || creativeProps.embedded} onLogSaved={creativeProps.onGenerationLogSaved} />
                </div>
            </div>
        </div>
    );
}
