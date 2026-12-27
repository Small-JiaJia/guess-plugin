// ============================================================
// 插件主类：猜角色 (Guess)
// 路径：./plugins/guess-plugin/apps/guess.js
// 职责：定义插件类，整合各功能模块，注册规则
// ============================================================

import plugin from '../../../lib/plugins/plugin.js'
import * as normal from './normal.js'
import * as birthday from './birthday.js'
import * as icon from './icon.js'
import * as puzzle from './puzzle.js'
import * as common from './common.js'
import * as pixel from './pixel.js'
import * as language from './language.js'
import * as shadow from './shadow.js'
import * as install from './install.js'
import * as intel from './intel.js'
import { loadRoleData, loadBirthdayMessages } from './core.js'

export default class Guess extends plugin {
    constructor() {
        super({
            name: '猜角色',
            dsc: '猜原神角色 (头像/侧脸/全身/名片/命座/天赋/料理/生日贺图/碎碎冰猜立绘/角色)',
            event: 'message',
            // 比图鉴插件（默认 -100）更优先：开局作答时先由这里接住消息；
            // 没开局时下面的作答规则会返回 false，消息照常交给其它插件
            priority: -200,
            rule: [
                { reg: '^(#猜角色帮助|#帮助)$', fnc: 'help' },
                // 资源安装：启动时不下载任何素材，由用户主动触发
                // 状态查询不限制权限，安装本身仅限主人（在 install.js 内校验）
                { reg: '^#查看素材状态$', fnc: 'showAssetStatus' },
                { reg: '^#安装猜角色资源$', fnc: 'installHint' },
                { reg: '^#确认安装猜角色资源$', fnc: 'installConfirm' },
                { reg: '^#命座猜角色(简单|普通|困难)?$', fnc: 'startIconConstellation' },
                { reg: '^#天赋猜角色(简单|普通|困难)?$', fnc: 'startIconTalent' },
                { reg: '^#料理猜角色(简单|普通|困难)?$', fnc: 'startIconFood' },
                { reg: '^#猜生日贺图$', fnc: 'startBirthday' },
                { reg: '^#碎碎冰猜(立绘|角色)\\s*(\\d+)?$', fnc: 'startPuzzle' },
                { reg: '^#像素猜角色$', fnc: 'startPixelGame' },
                { reg: '^#多语言猜角色$', fnc: 'startLanguageGame' },
                { reg: '^#剪影猜角色$', fnc: 'startShadowGame' },
                { reg: '^#芙一把$', fnc: 'startIntelGame' },
                { reg: '^#猜(头像(?:侧脸)?|角色(?:困难|地狱|小名片|名片)?|立绘)$', fnc: 'guessCommand' },
                { reg: '^#提示$', fnc: 'hint' },
                { reg: '^#看答案$', fnc: 'reveal' },
                { reg: '^#结束(猜)?(角色|头像)?$', fnc: 'endGame' },
                { reg: '^(?!#).+$', fnc: 'guess', log: false }
            ]
        })

        // 预先加载数据
        this.loaded = false
        this.loadData()

        // 将各模块的方法绑定到实例上，供规则调用
        this.help = common.help
        this.hint = common.hint
        this.reveal = common.reveal
        this.endGame = common.endGame
        this.guess = common.guess
        this.guessCommand = normal.guessCommand
        this.startBirthday = birthday.startBirthday
        this.startLanguageGame = language.startLanguageGame

        // 图标模式需要额外包装，因为它们需要传递 baseMode 和 difficulty
        this.installHint = install.installHint
        this.installConfirm = install.installConfirm
        this.showAssetStatus = install.showAssetStatus
        this.startIconConstellation = (e) => {
            const match = e.msg.match(/^#命座猜角色(简单|普通|困难)?$/)
            const difficulty = match?.[1] || '普通'
            return icon.startIconGame(e, 'constellation', difficulty, '命座')
        }
        this.startIconTalent = (e) => {
            const match = e.msg.match(/^#天赋猜角色(简单|普通|困难)?$/)
            const difficulty = match?.[1] || '普通'
            return icon.startIconGame(e, 'talent', difficulty, '天赋')
        }
        this.startIconFood = (e) => {
            const match = e.msg.match(/^#料理猜角色(简单|普通|困难)?$/)
            const difficulty = match?.[1] || '普通'
            return icon.startIconGame(e, 'food', difficulty, '料理')
        }
        this.startPuzzle = puzzle.startPuzzle
        this.startPixelGame = pixel.startPixelGame
        this.startShadowGame = shadow.startShadowGame
        this.startIntelGame = intel.startIntelGame
    }

    async loadData() {
        try {
            const [{ roleNames, aliasMap }] = await Promise.all([
                loadRoleData(),
                loadBirthdayMessages()
            ])
            this.roleNames = roleNames
            this.aliasMap = aliasMap
            this.loaded = true
        } catch (e) {
            logger?.error('[猜角色] 加载失败', e)
        }
    }
}
