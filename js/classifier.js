/**
 * 本地离线自动分类引擎
 * 根据商户名称与商品说明自动归类支出，完全本地规则匹配，零联网。
 */

export const CATEGORY_RULES = [
  {
    category: '餐饮美食',
    icon: '🍜',
    keywords: [
      '餐饮', '美食', '吃饭', '买菜', '喝水', '饮料', '咖啡', '瑞幸', '星巴克', '喜茶', '奈雪', '蜜雪', '茶百道', '霸王茶姬', '柠檬茶', '螺蛳粉', '蛋包饭', '冷吃', '金桔',
      '美团外卖', '外卖', '饿了么', '麦当劳', '肯德基', '汉堡', '必胜客', '海底捞', '火锅', '烧烤', '夜宵', '零食',
      '奶茶', '面包', '蛋糕', '甜品', '早餐', '早饭', '午餐', '午饭', '晚餐', '晚饭', '面馆', '饭店', '餐厅', '食堂',
      '便利店', '7-11', '罗森', '全家', '美宜佳', '超市', '盒马', '山姆', '永辉', '大润发', '水果', '生鲜', '买水果', '点餐', '买水'
    ]
  },
  {
    category: '固定开销',
    icon: '📌',
    keywords: [
      '房租', '房贷', '按揭', '物业', '物业费', '水费', '电费', '水电', '燃气', '煤气', '取暖费', '宽带', '网费', '话费', '手机费', '月租',
      '养车', '车贷', '车险', '汽车保险', '保险', '保养', '汽车保养', '修车', '洗车', '加油', '油费', '中石化', '中石油', '停车', '停车费', '顺易通', '捷停车', '高速', 'ETC', '年检', '违章'
    ]
  },
  {
    category: '交通出行',
    icon: '🚇',
    keywords: [
      '滴滴', '高德打车', '打车', '打的', '出租车', '网约车', '花小猪', '曹操', 'T3', '顺风车',
      '地铁', '公交', '乘车码', '通卡', '羊城通', '一卡通', '铁路', '12306', '高铁', '火车', '动车',
      '航空', '机票', '航旅', '哈啰', '青桔', '美团单车', '共享单车'
    ]
  },
  {
    category: '购物消费',
    icon: '🛍️',
    keywords: [
      '淘宝', '天猫', '京东', '拼多多', '唯品会', '得物', '小红书', '抖音', '快手', '网易严选',
      '优衣库', 'ZARA', '无印良品', '名创优品', '小米', '苹果', 'Apple', '华为', '旗舰店',
      '百货', '服饰', '买衣服', '衣服', '鞋子', '鞋帽', '数码', '美妆', '护肤', '化妆品', '口红', '屈臣氏', '丝芙兰', '快递', '菜鸟', '顺丰', '逛街', '网购'
    ]
  },
  {
    category: '居家日用',
    icon: '🏠',
    keywords: [
      '日用', '纸巾', '洗衣', '保洁', '家居', '宜家', '五金', '宠物', '猫粮', '狗粮', '生活用品'
    ]
  },
  {
    category: '医疗健康',
    icon: '💊',
    keywords: [
      '医院', '诊所', '药店', '药房', '大参林', '海王星辰', '益丰', '老百姓', '体检', '口腔',
      '牙科', '眼科', '挂号', '医保', '医疗', '买药', '健康'
    ]
  },
  {
    category: '休闲娱乐',
    icon: '🎬',
    keywords: [
      '电影', '影城', '万达影城', '猫眼', '淘票票', 'KTV', '剧本杀', '密室', '游乐', '门票',
      '视频', '腾讯视频', '爱奇艺', '优酷', '哔哩哔哩', 'B站', '网易云', 'QQ音乐', '会员',
      '游戏', 'Steam', 'Switch', '健身', '瑜伽', '台球'
    ]
  }
];

export const ALL_CATEGORIES = [
  ...CATEGORY_RULES.map((r) => ({ category: r.category, icon: r.icon })),
  { category: '其他支出', icon: '🧾' }
];

/**
 * 自动识别消费分类
 * @param {string} merchant 商户名称
 * @param {string} note 商品说明/备注
 * @returns {{ category: string, icon: string }}
 */
export function classifyExpense(merchant = '', note = '') {
  const haystack = `${merchant} ${note}`.toLowerCase();
  for (const rule of CATEGORY_RULES) {
    for (const kw of rule.keywords) {
      if (haystack.includes(kw.toLowerCase())) {
        return { category: rule.category, icon: rule.icon };
      }
    }
  }
  return { category: '其他支出', icon: '🧾' };
}

export function getCategoryIcon(category) {
  const found = ALL_CATEGORIES.find((c) => c.category === category);
  return found ? found.icon : '🧾';
}
